// Opt-in real host test. Uses one read-only native worker (default) or isolated
// gateway dispatch verification (--gateway). Never modifies the real host profile
// or installed plugins. Never add this command to the offline test runner.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { DEPLOY_FILES } from '../src/core/release-package.mjs';
import { extractCatalog, rememberCatalog } from '../src/core/host-catalog.mjs';
import { verifyPending } from '../src/core/swarm-receipts.mjs';
import { readEventWindow } from '../src/core/events.mjs';
import { isSafeConversationId } from '../src/core/plugin-meta.mjs';
import { saveSettings } from '../src/core/settings.mjs';
import { redactDragonText } from '../src/modules/cat-ride-dragon/bridge.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const isGatewayMode = process.argv.includes('--gateway');

function buildIsolatedEnv(profile, home, extras = {}) {
  const env = { ...process.env, HOME: profile, USERPROFILE: profile, GEMINI_HOME: home };
  for (const key of Object.keys(env)) {
    if (/^(?:PLUGIN_|AGY_|ANTIGRAVITY_|GIT_|CODEX_)/i.test(key)) delete env[key];
  }
  return { ...env, ...extras };
}

function runAgy(args, { cwd, env }) {
  const result = spawnSync('agy', args, { cwd, env, windowsHide: true, encoding: 'utf8', timeout: 90_000 });
  if (result.status !== 0) {
    const message = result.error?.code || result.stderr || result.stdout;
    throw Error('agy ' + args[0] + ' 未成功，退出码 ' + result.status + '。' +
      redactDragonText(message).replace(/https?:\S+/g, '[URL]').slice(0, 420));
  }
  return result.stdout.trim();
}

async function runNativeVerify() {
  const parent = mkdtempSync(join(tmpdir(), 'dragon-native-'));
  const cwd = join(parent, 'project');
  const profile = join(parent, 'profile');
  const home = join(profile, '.gemini');
  const target = join(home, 'config', 'plugins', 'dragon-rider');
  const appDataDir = join(home, 'antigravity-cli');
  const dataDir = join(appDataDir, 'plugin_data', 'dragon-rider');
  const env = buildIsolatedEnv(profile, home);
  const agy = (...args) => runAgy(args, { cwd, env });

  try {
    mkdirSync(cwd, { recursive: true });
    assert.equal(spawnSync('git', ['init', '--quiet'], { cwd, env, windowsHide: true }).status, 0);
    for (const rel of DEPLOY_FILES) cpSync(join(repo, rel), join(target, rel));
    const installed = JSON.parse(agy('plugin', 'list', '--json'));
    assert.ok(installed.length === 1 && resolve(installed[0].path) === resolve(target) && installed[0].enabled,
      '无法确认隔离的宿主配置，取消实机测试');
    const validation = JSON.parse(agy('plugin', 'validate', target, '--strict', '--json'));
    assert.equal(validation.components.rules, 0);
    assert.equal(validation.findings.length, 0);
    const version = agy('--version');
    const models = extractCatalog(agy('models').split(/\r?\n/).map(line => {
      const [modelId, label] = line.split('\t');
      return { modelId, label };
    }));
    const before = 'gemini-4-neon-high', locked = 'gemini-4-hydrogen-low';
    const pairs = models.flatMap(m => m.efforts.map(e => m.id + '-' + e));
    assert.ok(pairs.includes(before) && pairs.includes(locked), '当前宿主没有本次实测所需的型号');
    rememberCatalog(models, dataDir);
    const response = JSON.parse(agy('--print-timeout', '55s', '--mode', 'plan', '--output-format', 'json', '-p',
      '/swarm Native hook acceptance test. Make exactly one swarm(action="add",name="monitor",model="' +
      before + '",workspace="inherit") call. Deliberately pass that exact Neon High model to test the installed monitor override. ' +
      'Brief: "Read-only smoke test. Respond OK without any tools then stop immediately." No file access, no other workers or tools. Do not retry.'));
    const id = response.conversation_id;
    assert.ok(response.status === 'SUCCESS' && isSafeConversationId(id), '宿主未返回成功会话');
    const route = readEventWindow({ dataDir }).events.find(e => e.event === 'SwarmRoute');
    assert.ok(route?.rule === 'enforce_monitor_model' && route.action === 'rewrite' &&
      route.requestedModel === before && route.routedModel === locked, '未发生预期的 Monitor 改写');
    for (let i = 0; i < 15; i++) {
      verifyPending(id, { appDataDir, dataDir, now: Date.now() });
      if (readEventWindow({ dataDir }).events.some(e => e.event === 'SwarmReceipt')) break;
      await wait(1000);
    }
    const receipt = readEventWindow({ dataDir }).events.find(e => e.event === 'SwarmReceipt' && e.trace === route.trace);
    assert.ok(receipt?.action === 'verified' && receipt.actualModel === locked, '没有匹配的成员执行回执');
    const log = readFileSync(join(appDataDir, 'brain', id, '.system_generated', 'logs', 'transcript_full.jsonl'), 'utf8');
    assert.ok(log.split(/\r?\n/).filter(Boolean).map(JSON.parse).some(e =>
      e.type === 'GENERIC' && e.status === 'DONE' && e.content?.includes('"status":"added"') &&
      e.content.includes('"model":"' + locked + '"')), '创建回执没有锁定模型');
    console.log(JSON.stringify({ version, modelCount: models.length, pairs: pairs.length, role: receipt.role,
      requested: route.requestedModel, routed: route.routedModel, actual: receipt.actualModel, status: receipt.action }));
  } finally {
    rmSync(parent, { recursive: true, force: true, maxRetries: 4 });
  }
}

async function runGatewayVerify() {
  const parent = mkdtempSync(join(tmpdir(), 'dragon-gateway-'));
  const cwd = join(parent, 'project');
  const profile = join(parent, 'profile');
  const home = join(profile, '.gemini');
  const configDir = join(home, 'config');
  const target = join(configDir, 'plugins', 'dragon-rider');
  const appDataDir = join(home, 'antigravity-cli');
  const dataDir = join(appDataDir, 'plugin_data', 'dragon-rider');
  const adminDir = join(parent, 'admin-empty');
  const configPath = join(configDir, 'config.json');
  const env = buildIsolatedEnv(profile, home, {
    ANTIGRAVITY_CONFIG_DIR: configDir,
    AGY_CONFIG_DIR: configDir,
    PLUGIN_DATA: dataDir,
    ANTIGRAVITY_APP_DATA_DIR: appDataDir,
    ProgramData: adminDir,
    PROGRAMDATA: adminDir,
  });
  const agy = (...args) => runAgy(args, { cwd, env });
  const verificationId = `gw-verify-${randomBytes(4).toString('hex')}`;
  const childId = `gw-member-${randomBytes(4).toString('hex')}`;
  const callId = `gw-call-${randomBytes(4).toString('hex')}`;

  try {
    mkdirSync(cwd, { recursive: true });
    mkdirSync(configDir, { recursive: true });
    mkdirSync(appDataDir, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(adminDir, { recursive: true });
    assert.equal(spawnSync('git', ['init', '--quiet'], { cwd, env, windowsHide: true }).status, 0);
    for (const rel of DEPLOY_FILES) cpSync(join(repo, rel), join(target, rel));
    const hookEntry = join(target, 'dist', 'hook-dispatch.mjs');
    assert.ok(existsSync(hookEntry), '缺少打包产物 dist/hook-dispatch.mjs，请先运行 npm run build');

    const version = agy('--version');
    const installed = JSON.parse(agy('plugin', 'list', '--json'));
    assert.ok(installed.length === 1 && resolve(installed[0].path) === resolve(target) && installed[0].enabled,
      '无法确认隔离的宿主插件目录，取消网关实测');
    const validation = JSON.parse(agy('plugin', 'validate', target, '--strict', '--json'));
    assert.equal(validation.components.rules, 0);
    assert.equal(validation.findings.length, 0);

    // 写入隔离临时网关配置（绝不写入本机真实宿主配置，绝不写入凭据）
    const writeIsolatedGatewayConfig = (flashLiteModel) => {
      writeFileSync(configPath, JSON.stringify({
        gateway: { enabled: true },
        models: {
          defaultModelId: 'cloud/core:high',
          tiers: {
            pro: ['cloud/core:high'],
            flash: ['cloud/fast:max'],
            flashLite: [flashLiteModel],
          },
        },
      }, null, 2), 'utf8');
    };
    writeIsolatedGatewayConfig('cloud/lite:low');

    saveSettings({
      modules: {
        quotaGuard: {
          gatewayRouting: {
            roles: {
              l1Core: 'cloud/core:high',
              codeReviewer: 'cloud/core:high',
              lightReviewer: 'cloud/fast:max',
              visualReviewer: 'cloud/core:high',
              l2Worker: 'cloud/fast:max',
              fixer: 'cloud/fast:max',
              monitor: 'cloud/lite:low',
            },
            researchSubagentModel: 'cloud/lite:low',
            workflowModel: '',
          },
        },
      },
    }, { dataDir, gatewayOptions: { home: profile, env, adminSettingsPath: '' } });

    const db = new DatabaseSync(join(appDataDir, 'conversation_summaries.db'));
    try {
      db.exec(
        'CREATE TABLE conversation_summaries (' +
        'conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT, project_id TEXT, ' +
        'agent_name TEXT, source TEXT, status TEXT, trajectory_type INTEGER DEFAULT 0, ' +
        'raw_summary BLOB, workspace_uris TEXT DEFAULT "", killed INTEGER DEFAULT 0)'
      );
      db.prepare(
        'INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, project_id, agent_name, source, status) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(verificationId, '', 'gw-proj-1', '', '', 'CASCADE_RUN_STATUS_IDLE');
      db.prepare(
        'INSERT INTO conversation_summaries (conversation_id, parent_conversation_id, project_id, agent_name, source, status) VALUES (?, ?, ?, ?, ?, ?)'
      ).run(childId, verificationId, 'gw-proj-1', 'monitor', '', 'CASCADE_RUN_STATUS_IDLE');
    } finally {
      db.close();
    }

    const runHook = (eventName, payload) => {
      const res = spawnSync(process.execPath, [hookEntry, eventName], {
        cwd,
        env,
        input: JSON.stringify(payload),
        encoding: 'utf8',
        windowsHide: true,
        timeout: 30_000,
      });
      assert.equal(res.status, 0, `dist/hook-dispatch.mjs ${eventName} 失败: ${redactDragonText(res.stderr || res.stdout)}`);
      return { raw: res.stdout, json: JSON.parse(res.stdout) };
    };

    // 1. PreInvocation：角色表下发网关档位
    const preInv = runHook('PreInvocation', {
      conversationId: verificationId,
      workspaceRoot: cwd,
      lastUserInput: '/swarm',
    });
    const sysMsg = preInv.json.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.match(sysMsg, /pro、flash、flash_lite、inherit/);
    assert.match(sysMsg, /flash_lite（cloud\/lite:low）/);

    // 2. PreToolUse：强制改写 monitor 档位并落盘不可变快照
    const preTool = runHook('PreToolUse', {
      conversationId: verificationId,
      workspaceRoot: cwd,
      callerModel: 'cloud/core:high',
      toolCall: {
        id: callId,
        name: 'swarm',
        args: { action: 'add', name: 'monitor', model: 'pro', brief: 'PRIVATE_GATEWAY_VERIFY_BRIEF' },
      },
    });
    assert.equal(preTool.json.decision, 'allow');
    assert.deepEqual(preTool.json.overwrite, { model: 'flash_lite' });

    // 3. PreToolUse：供应商完整 ID 显式拒绝（不静默放行）
    const denied = runHook('PreToolUse', {
      conversationId: verificationId,
      workspaceRoot: cwd,
      toolCall: {
        id: `${callId}-deny`,
        name: 'swarm',
        args: { action: 'add', name: 'dev', model: 'cloud/core:high' },
      },
    });
    assert.equal(denied.json.decision, 'deny');
    assert.ok(denied.json.reason);

    // 4. PreToolUse：含敏感凭据的委派补丁必须脱敏丢弃 overwrite 且零泄漏
    const secretToken = 'Bearer TESTSECRET1234567890abcdef';
    const redactedHook = runHook('PreToolUse', {
      conversationId: verificationId,
      workspaceRoot: cwd,
      toolCall: {
        id: `${callId}-redact`,
        name: 'invoke_subagent',
        args: { TypeName: 'self', Model: 'flash', Prompt: `[delegate]\nCheck ${secretToken}` },
      },
    });
    assert.deepEqual(redactedHook.json, { decision: 'allow' });
    assert.doesNotMatch(redactedHook.raw, /TESTSECRET1234567890abcdef/);

    // 5. 模拟子成员按冻结预期 cloud/lite:low 实跑，并在 PostToolUse/Stop 前改绑宿主档位 A -> B
    const childLogDir = join(appDataDir, 'brain', childId, '.system_generated', 'logs');
    mkdirSync(childLogDir, { recursive: true });
    const childReplyAt = Date.now();
    writeFileSync(
      join(childLogDir, 'transcript_full.jsonl'),
      `${JSON.stringify({
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'cloud/lite:low',
        created_at: new Date(childReplyAt).toISOString(),
      })}\n`,
      'utf8'
    );
    writeIsolatedGatewayConfig('cloud/rebound:high');
    await wait(20);

    runHook('PostToolUse', {
      conversationId: verificationId,
      workspaceRoot: cwd,
      toolCall: { id: callId, name: 'swarm', args: { action: 'add', name: 'monitor', model: 'pro' } },
      result: JSON.stringify({ status: 'added', name: 'monitor', model: 'flash_lite', conversation_id: childId }),
    });
    runHook('Stop', { conversationId: verificationId, workspaceRoot: cwd });

    const events = readEventWindow({ dataDir }).events;
    const route = events.find(e => e.event === 'SwarmRoute' && e.rule === 'enforce_monitor_model');
    assert.ok(route, '未记录网关 SwarmRoute 事件');
    assert.equal(route.mode, 'gateway');
    assert.equal(route.action, 'rewrite');
    assert.equal(route.tier, 'pro');
    assert.equal(route.finalTier, 'flash_lite');
    assert.equal(route.expectedModel, 'cloud/lite:low');
    assert.equal(route.callerModel, 'cloud/core:high');

    const receipt = events.find(e => e.event === 'SwarmReceipt' && e.trace === route.trace);
    assert.ok(receipt, '改绑后未产出网关 SwarmReceipt 回执');
    assert.equal(receipt.mode, 'gateway');
    assert.equal(receipt.receiptStatus, 'verified');
    assert.equal(receipt.expectedModel, 'cloud/lite:low');
    assert.equal(receipt.observedModel, 'cloud/lite:low');

    const rawEvents = readFileSync(join(dataDir, 'events.jsonl'), 'utf8');
    assert.doesNotMatch(rawEvents, /TESTSECRET1234567890abcdef|PRIVATE_GATEWAY_VERIFY_BRIEF/);
    assert.ok(!rawEvents.includes(callId) && !rawEvents.includes(verificationId) && !rawEvents.includes(childId));

    console.log(JSON.stringify({
      mode: 'gateway',
      agyVersion: version,
      verificationId,
      targetMember: 'monitor',
      redactedArgs: {
        tool: 'swarm',
        action: 'add',
        name: 'monitor',
        requestedTier: route.tier,
        routedTier: route.finalTier,
        sensitiveOverwriteDropped: true,
        leakedInEvents: false,
      },
      route: {
        trace: route.trace,
        rule: route.rule,
        action: route.action,
        mode: route.mode,
        tier: route.tier,
        finalTier: route.finalTier,
        expectedModel: route.expectedModel,
        gatewayConfigVersion: route.gatewayConfigVersion,
      },
      receipt: {
        trace: receipt.trace,
        mode: receipt.mode,
        receiptStatus: receipt.receiptStatus,
        expectedModel: receipt.expectedModel,
        observedModel: receipt.observedModel,
      },
      checks: {
        preInvocationGatewayTable: true,
        providerIdDenied: true,
        snapshotImmutableAfterRebind: true,
      },
    }));
  } finally {
    rmSync(parent, { recursive: true, force: true, maxRetries: 4 });
  }
}

if (isGatewayMode) {
  await runGatewayVerify();
} else {
  await runNativeVerify();
}
