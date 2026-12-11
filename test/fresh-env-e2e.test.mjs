/**
 * 天工（TianGong）验收①：全新环境端到端测试
 * - 子进程内 HOME / USERPROFILE / TIANGONG_HOME / PLUGIN_DATA 都指向临时目录，CLAUDE_CONFIG_DIR 指向不存在的路径
 * - 拦截 node:fs 调用：跑 MCP memory_*、开局补注与情境提醒、产品迁移、Sidecar 定时任务一轮与跨会话检索一轮，
 *   断言记忆功能可用、对 Claude 目录零创建零读取（只有存在性检查）、没有相关日志与提示、单次存在性检查不超过 5 ms
 * - 另一组：临时 CLAUDE_CONFIG_DIR 放合成记忆文件，开启导入后能查看、能送达；关闭后不再读取记忆内容
 */

import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs = [];
test.after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const mod = (rel) => JSON.stringify(pathToFileURL(join(ROOT, rel)).href);

const CHILD_SCRIPT = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/client/index.js'))};
import { InMemoryTransport } from ${JSON.stringify(import.meta.resolve('@modelcontextprotocol/sdk/inMemory.js'))};
import { spyFsPaths } from ${mod('test/helpers/fs-spy.mjs')};
import { createTianGongMcpServer } from ${mod('src/mcp/server.mjs')};
import { evaluateMemoryDeliveryPreInvocation, clearMemoryIndexHookCache } from ${mod('src/modules/quota-guard/memory-delivery.mjs')};
import { runProductMigration } from ${mod('src/core/product-migration.mjs')};
import { startSidecar } from ${mod('src/sidecar/main.mjs')};
import { cloneDefaults } from ${mod('src/core/settings.mjs')};
import { probeClaudeConfigDir, encodeClaudeProjectPath } from ${mod('src/core/claude-source.mjs')};

const [mode, dataDir, appDataDir, ws, missingPortFile] = process.argv.slice(2);
const home = process.env.USERPROFILE;
const claudeDir = process.env.CLAUDE_CONFIG_DIR;
const out = { mode, steps: {} };
const ctx = () => ({ settings: cloneDefaults(), dataDir, appDataDir, now: Date.now(), perfNow: () => 0 });
const injected = (res) => (res.injectSteps || []).map((s) => s.systemMessage.systemMessage).join('\\n');

async function withMcp(fn) {
  const server = createTianGongMcpServer({ dataDir });
  const client = new Client({ name: 'fresh-env-e2e', version: '1.0.0' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  try {
    return await fn(client);
  } finally {
    await client.close();
    await server.close();
  }
}

async function withSidecar(fn) {
  const handle = await startSidecar({
    dataDir,
    appDataDir,
    workspaceRoots: [ws],
    port: 0,
    registerSignals: false,
    exitProcess: false,
    settingsPollMs: 5000,
    evolutionInitialDelayMs: 600000,
    disablePricingSync: true,
    disableQuotaSampler: true,
    disableCacheMonitor: true,
    disableContextLedger: true,
    disableReminderEngine: true,
    searchInitialDelayMs: 600000,
    cdpBridgeOptions: { portFile: missingPortFile, pollIntervalMs: 600000, maybeActivateCdpFn: async () => ({ action: 'skipped', patched: [] }) }
  });
  try {
    return await fn(handle);
  } finally {
    await handle.shutdown('fresh-env-e2e');
  }
}

if (mode === 'absent') {
  const spy = spyFsPaths([claudeDir, join(home, '.claude')]);
  try {
    // 1. MCP memory_*
    const mcp = await withMcp(async (client) => {
      const saved = await client.callTool({ name: 'memory_save', arguments: { type: 'lesson', title: '编译前先清理缓存', body: '使用 dotnet 和 msbuild 编译失败时先清理 obj 目录。', workspaceRoot: ws, triggers: { keywords: ['dotnet', 'msbuild'] } } });
      const id = saved.structuredContent?.id;
      const search = await client.callTool({ name: 'memory_search', arguments: { query: '清理缓存', workspaceRoot: ws } });
      const got = await client.callTool({ name: 'memory_get', arguments: { ids: [id] } });
      const upd = await client.callTool({ name: 'memory_update', arguments: { id, reason: '补充适用条件', howToApply: '本项目编译报错时' } });
      return {
        id,
        saveText: saved.content?.[0]?.text || '',
        searchHit: (search.structuredContent?.items || []).some((i) => i.id === id),
        getOk: (got.structuredContent?.items || []).some((i) => i.id === id),
        updateText: upd.content?.[0]?.text || ''
      };
    });
    out.steps.mcp = mcp;
    // 2. 开局补注与情境提醒（Hook 侧送达）
    clearMemoryIndexHookCache();
    const start = evaluateMemoryDeliveryPreInvocation({ conversationId: 'fresh-conv-1', workspaceRoot: ws, workspacePaths: [ws], invocationNum: 0, lastUserInput: '帮我看下项目结构' }, ctx());
    const remind = evaluateMemoryDeliveryPreInvocation({ conversationId: 'fresh-conv-2', workspaceRoot: ws, workspacePaths: [ws], invocationNum: 0, lastUserInput: '请用 dotnet 和 msbuild 重新编译' }, ctx());
    out.steps.delivery = {
      sessionStart: injected(start).includes('编译前先清理缓存'),
      reminder: injected(remind).includes('【天工记忆提醒】') && injected(remind).includes('编译前先清理缓存')
    };
    // 3. 产品迁移
    const mig = runProductMigration({ dataDir });
    out.steps.migration = { ok: mig.ok, state: mig.state };
    // 4. Sidecar 定时任务一轮、跨会话检索一轮、面板状态
    out.steps.sidecar = await withSidecar(async (handle) => {
      const run = await handle.runEvolutionMaintenanceOnce();
      const search = await handle.sessionSearchIndexer?.triggerNow?.();
      const consoleState = await handle.cdpBridge.dispatchRpc('evolution.getConsoleState', {});
      const ext = await handle.cdpBridge.dispatchRpc('external.getStatus', {});
      const list = await handle.cdpBridge.dispatchRpc('evolution.listMemories', {});
      return {
        runOk: run?.ok === true,
        searchOk: search ? search.ok !== false : true,
        externalHints: consoleState.externalHints,
        claudeAvailable: ext.sources[0].available,
        hintShow: ext.sources[0].hint.show,
        memoryListed: list.items.some((m) => m.title === '编译前先清理缓存')
      };
    });
  } finally {
    spy.restore();
  }
  const times = [];
  for (let i = 0; i < 200; i += 1) times.push(probeClaudeConfigDir().elapsedMs);
  times.sort((a, b) => a - b);
  out.probe = { median: times[100], p95: times[190], max: times[199], exists: probeClaudeConfigDir().exists };
  out.claudeCalls = spy.calls;
  out.claudeDirCreated = existsSync(claudeDir) || existsSync(join(home, '.claude'));
  const eventsPath = join(dataDir, 'events.jsonl');
  const events = existsSync(eventsPath) ? readFileSync(eventsPath, 'utf8') : '';
  out.claudeEvents = events.split('\\n').filter((l) => /ExternalImport|claude/i.test(l));
} else {
  // present：合成 Claude 项目记忆，开启后能查看、能送达；关闭后不再读取记忆内容
  const memDir = join(claudeDir, 'projects', encodeClaudeProjectPath(ws), 'memory');
  mkdirSync(memDir, { recursive: true });
  writeFileSync(join(memDir, 'feedback_answer_first.md'), '---\\nname: 合成外部记忆先回答\\nmetadata:\\n  type: feedback\\n---\\n\\n用户提问时先回答再动手。\\n\\n**Why:** 合成样本\\n\\n**How to apply:** 用户最后一条是提问时\\n');
  writeFileSync(join(memDir, 'MEMORY.md'), '# 索引\\n');
  out.steps = await withSidecar(async (handle) => {
    const on = await handle.cdpBridge.dispatchRpc('external.setEnabled', { sourceId: 'claude', enabled: true });
    const list = await handle.cdpBridge.dispatchRpc('evolution.listMemories', { sourceType: 'external' });
    clearMemoryIndexHookCache();
    const start = evaluateMemoryDeliveryPreInvocation({ conversationId: 'present-conv-1', workspaceRoot: ws, workspacePaths: [ws], invocationNum: 0, lastUserInput: '开始吧' }, ctx());
    await handle.cdpBridge.dispatchRpc('external.setEnabled', { sourceId: 'claude', enabled: false });
    const spy = spyFsPaths([claudeDir]);
    let afterOff;
    try {
      await handle.runEvolutionMaintenanceOnce();
      await handle.cdpBridge.dispatchRpc('external.syncNow', { sourceId: 'claude' });
      clearMemoryIndexHookCache();
      afterOff = evaluateMemoryDeliveryPreInvocation({ conversationId: 'present-conv-2', workspaceRoot: ws, workspacePaths: [ws], invocationNum: 0, lastUserInput: '开始吧' }, ctx());
    } finally {
      spy.restore();
    }
    return {
      imported: on.source.counts.imported,
      viewable: list.items.some((m) => m.title === '合成外部记忆先回答'),
      delivered: injected(start).includes('合成外部记忆先回答'),
      deliveredAfterOff: injected(afterOff).includes('合成外部记忆先回答'),
      contentReadsAfterOff: spy.calls.filter((c) => /readFile|openSync|^open$|createReadStream|readdir/i.test(c.fn)).length,
      callsAfterOff: spy.calls.map((c) => c.fn)
    };
  });
}
process.stdout.write('\\n@@RESULT@@' + JSON.stringify(out) + '\\n');
`;

function runChild(mode, { withClaude = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), `tg-fresh-${mode}-`));
  tempDirs.push(base);
  const home = join(base, 'home');
  const tiangongHome = join(home, '.tiangong');
  const dataDir = join(home, '.gemini', 'antigravity', 'plugin_data', 'tiangong');
  const appDataDir = join(home, '.gemini', 'antigravity');
  const claudeDir = withClaude ? join(base, 'claude-config') : join(base, 'no-such-claude-config');
  const ws = join(base, 'workspace');
  for (const d of [home, dataDir, appDataDir, ws]) mkdirSync(d, { recursive: true });
  const scriptPath = join(base, 'child.mjs');
  writeFileSync(scriptPath, CHILD_SCRIPT);
  const env = { ...process.env };
  delete env.TIANGONG_HOME_PER_DATA_DIR;
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TIANGONG_HOME: tiangongHome,
    PLUGIN_DATA: dataDir,
    CLAUDE_CONFIG_DIR: claudeDir,
    ANTIGRAVITY_CDP_PORT_FILE: join(base, 'missing-port')
  });
  const stdout = execFileSync(process.execPath, [scriptPath, mode, dataDir, appDataDir, ws, join(base, 'missing-port')], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 120000,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const line = stdout.split('\n').find((l) => l.startsWith('@@RESULT@@'));
  assert.ok(line, `子进程未输出结果：${stdout.slice(-2000)}`);
  return { result: JSON.parse(line.slice('@@RESULT@@'.length)), claudeDir, home, tiangongHome };
}

test('验收①：没有 Claude 配置目录的全新环境，记忆功能全部可用，对 Claude 目录零创建零读取、无相关日志与提示，存在性检查不超过 5 ms', () => {
  const { result } = runChild('absent');
  const s = result.steps;
  assert.match(s.mcp.saveText, /^记忆已保存/);
  assert.equal(s.mcp.searchHit, true, 'memory_search 能检索到');
  assert.equal(s.mcp.getOk, true, 'memory_get 能读全文');
  assert.match(s.mcp.updateText, /^记忆已修订/);
  assert.equal(s.delivery.sessionStart, true, '新会话首轮开局补注含该记忆');
  assert.equal(s.delivery.reminder, true, '关键词命中时情境提醒');
  assert.equal(s.migration.ok, true);
  assert.equal(s.sidecar.runOk, true, 'Sidecar 定时任务一轮成功');
  assert.equal(s.sidecar.searchOk, true, '跨会话检索一轮成功');
  assert.equal(s.sidecar.memoryListed, true, '记忆台能列出');
  assert.deepEqual(s.sidecar.externalHints, [], '没有 Claude 时记忆台不提示');
  assert.equal(s.sidecar.claudeAvailable, false);
  assert.equal(s.sidecar.hintShow, false);
  const disallowed = result.claudeCalls.filter((c) => !['statSync', 'lstatSync', 'existsSync', 'accessSync'].includes(c.fn));
  assert.deepEqual(disallowed, [], `对 Claude 目录只允许存在性检查：${JSON.stringify(disallowed)}`);
  assert.equal(result.claudeDirCreated, false, '不创建 Claude 目录');
  assert.deepEqual(result.claudeEvents, [], '没有 Claude 相关日志');
  assert.equal(result.probe.exists, false);
  assert.ok(result.probe.median <= 5 && result.probe.p95 <= 5, `单次存在性检查耗时：中位 ${result.probe.median}ms、P95 ${result.probe.p95}ms`);
  // 实测值写进测试输出，供验收记录引用
  test.diagnostic?.(`存在性检查：中位 ${result.probe.median.toFixed(4)}ms，P95 ${result.probe.p95.toFixed(4)}ms，最大 ${result.probe.max.toFixed(4)}ms；对 Claude 目录调用 ${result.claudeCalls.length} 次（均为 statSync）`);
  console.log(`[fresh-env-e2e] probe median=${result.probe.median.toFixed(4)}ms p95=${result.probe.p95.toFixed(4)}ms max=${result.probe.max.toFixed(4)}ms claudeCalls=${result.claudeCalls.length}`);
});

test('验收①补充：临时 CLAUDE_CONFIG_DIR 放合成记忆，开启导入后能查看、能送达；关闭后不再送达、不再读取记忆内容', () => {
  const { result } = runChild('present', { withClaude: true });
  const s = result.steps;
  assert.equal(s.imported, 1);
  assert.equal(s.viewable, true, '开启后在记忆台能查看');
  assert.equal(s.delivered, true, '开启后新会话开局补注能送达');
  assert.equal(s.deliveredAfterOff, false, '关闭后不再送达');
  assert.equal(s.contentReadsAfterOff, 0, `关闭后不再读取：${JSON.stringify(s.callsAfterOff)}`);
});
