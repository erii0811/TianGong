// Opt-in real host test. Uses one read-only native worker and the user's model quota.
// Never add this command to the offline test runner.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { DEPLOY_FILES } from '../src/core/release-package.mjs';
import { extractCatalog, rememberCatalog } from '../src/core/host-catalog.mjs';
import { verifyPending } from '../src/core/swarm-receipts.mjs';
import { readEventWindow } from '../src/core/events.mjs';
import { isSafeConversationId } from '../src/core/plugin-meta.mjs';
import { redactDragonText } from '../src/modules/cat-ride-dragon/bridge.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const parent = mkdtempSync(join(tmpdir(), 'dragon-native-'));
const cwd = join(parent, 'project');
const profile = join(parent, 'profile');
const home = join(profile, '.gemini');
const target = join(home, 'config', 'plugins', 'dragon-rider');
const appDataDir = join(home, 'antigravity-cli');
const dataDir = join(appDataDir, 'plugin_data', 'dragon-rider');
const env = { ...process.env, HOME: profile, USERPROFILE: profile, GEMINI_HOME: home };
for (const key of Object.keys(env)) {
  if (/^(?:PLUGIN_|AGY_|ANTIGRAVITY_|GIT_|CODEX_)/i.test(key)) delete env[key];
}
function agy(...args) {
  const result = spawnSync('agy', args, { cwd, env, windowsHide: true, encoding: 'utf8', timeout: 90_000 });
  if (result.status !== 0) {
    const message = result.error?.code || result.stderr || result.stdout;
    throw Error('agy ' + args[0] + ' 未成功，退出码 ' + result.status + '。' +
      redactDragonText(message).replace(/https?:\S+/g, '[URL]').slice(0, 420));
  }
  return result.stdout.trim();
}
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
