/**
 * 开发服务配置与模型出口的凭据回归。仅启动临时环回控制服务和输出合成日志的短命子进程。
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openEvolutionDb, upsertProjectMemory } from '../src/core/evolution-store.mjs';
import { createTianGongMcpServer, formatDevServerListSummary, formatDevServerLogsResult } from '../src/mcp/server.mjs';
import { createControlServer, openConfigFile } from '../src/sidecar/control-server.mjs';
import {
  deleteServerConfig, loadWorkspaceServerConfigs, saveServerGroups, upsertServerConfig
} from '../src/modules/dev-servers/config.mjs';
import { detectWorkspaceServers } from '../src/modules/dev-servers/detector.mjs';
import { createLogBuffer } from '../src/modules/dev-servers/log-buffer.mjs';
import { findPortOwner } from '../src/modules/dev-servers/ports.mjs';
import { createServerSupervisor } from '../src/modules/dev-servers/supervisor.mjs';
import { inspectServerPayload } from '../src/modules/dev-servers/credentials.mjs';

const GH = 'ghp_' + 'Q7w3E9r1T5y2U8i4O6p0A1s3D5f7G9h2J4k6';
const PW = 'Pz8!kLm2Qa';
const PEM = 'MIIEpAIBAAKCAQEA' + 'Ab12'.repeat(10);
const clean = { name: 'web', runtimeExecutable: process.execPath, runtimeArgs: ['emit.cjs'], env: { MODE: 'dev' } };
const secretCommand = { name: 'db', runtimeExecutable: 'sqlcmd', runtimeArgs: ['-Q', 'select 1; select 2', '-P', PW] };

function noSecrets(value) {
  const text = JSON.stringify(value).toLowerCase();
  for (const secret of [GH, PW, PEM]) {
    for (let i = 0; i + 8 <= secret.length; i++) {
      assert.equal(text.includes(secret.slice(i, i + 8).toLowerCase()), false, '不应留下任何连续 8 字原文');
    }
  }
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-dev-sinks-'));
  const dataDir = join(root, 'data');
  const workspaceRoot = join(root, 'repo');
  const home = join(root, 'home');
  const previous = process.env;
  t.after(() => {
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  const env = {
    HOME: home, USERPROFILE: home, APPDATA: join(root, 'roam'), LOCALAPPDATA: join(root, 'local'),
    TMP: root, TEMP: root, TMPDIR: root,
    TIANGONG_HOME: join(root, 'tg'), CLAUDE_CONFIG_DIR: join(root, 'absent-claude'), PLUGIN_DATA: dataDir,
    ANTIGRAVITY_CDP_PORT_FILE: join(root, 'absent-port'), TIANGONG_SIDECAR_NO_AUTOSTART: '1'
  };
  for (const name of ['BG_UPDATER', 'QUOTA_SAMPLER', 'PRICING_SYNC', 'CACHE_MONITOR', 'CONTEXT_LEDGER',
    'PRODUCT_MIGRATION', 'EVOLUTION', 'REMINDER_ENGINE', 'SESSION_SEARCH']) {
    env['TIANGONG_DISABLE_' + name] = '1';
  }
  for (const key of Object.keys(previous)) {
    if (/^(?:windir|systemroot|path|pathext|comspec|systemdrive|programfiles|programfiles\(x86\)|programw6432)$/i.test(key)) {
      env[key] = previous[key];
    }
  }
  process.env = env;
  for (const dir of [dataDir, workspaceRoot, home, env.APPDATA, env.LOCALAPPDATA]) mkdirSync(dir);
  writeFileSync(join(dataDir, 'settings.json'), JSON.stringify({ modules: { devServers: { autoEnableCdp: false } } }));
  return { root, workspaceRoot, dataDir, ...loadWorkspaceServerConfigs(workspaceRoot, { dataDir }) };
}

async function withClient(t, run, options = {}) {
  const f = fixture(t);
  const events = [];
  const replies = [];
  const supervisor = createServerSupervisor({ dataDir: f.dataDir, logThrottleMs: 0, onEvent: (evt) => events.push(evt) });
  const ctrl = createControlServer({ dataDir: f.dataDir, supervisor });
  const local = await ctrl.start(0);
  const request = async (path, { body }) => {
    const response = await fetch('http://127.0.0.1:' + local.port + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + local.token, 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    replies.push(data);
    return { ok: response.ok, data, code: data.code, error: data.error };
  };
  const server = createTianGongMcpServer({ dataDir: f.dataDir, sidecarRequestFn: request, ...options });
  const client = new Client({ name: 'local', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const call = (name, args) => client.callTool({ name, arguments: { workspaceRoot: f.workspaceRoot, ...args } });
    await run({ ...f, call, request, events, replies, supervisor });
  } finally {
    await Promise.allSettled([client.close(), server.close(), supervisor.dispose(), ctrl.close()]);
  }
}

for (const target of ['launch.json', 'private']) {
  test('SA-09 ' + target + ' 拒绝凭据配置，允许按原值传入普通参数', (t) => {
    const { workspaceRoot, dataDir, launchJsonPath, privatePath } = fixture(t);
    const path = target === 'private' ? privatePath : launchJsonPath;
    const options = { dataDir, target };
    for (const config of [
      { ...clean, env: { DB_PASSWORD: PW } }, { ...clean, name: GH }, secretCommand,
      { ...clean, runtimeArgs: ['--password', PW] }, { ...clean, runtimeArgs: ['[已脱敏:启动参数]'] },
      { ...clean, env: { DB_PASSWORD: '[已脱敏:口令]' } }
    ]) {
      assert.throws(() => upsertServerConfig(workspaceRoot, config, options), { code: 'SENSITIVE_SERVER_CONFIG' });
      assert.equal(existsSync(path), false);
    }
    const safe = { ...clean, runtimeArgs: ['run', 'dev', '-p', '8080'] };
    upsertServerConfig(workspaceRoot, safe, options);
    const saved = JSON.parse(readFileSync(path, 'utf8')).configurations[0];
    assert.deepEqual(saved.runtimeArgs, safe.runtimeArgs);
    assert.deepEqual(saved.env, clean.env);
  });

  test('SA-09 ' + target + ' 原件含旧凭据时不覆盖、不复制、不换成占位', (t) => {
    const { workspaceRoot, dataDir, launchJsonPath, privatePath } = fixture(t);
    const path = target === 'private' ? privatePath : launchJsonPath;
    mkdirSync(dirname(path), { recursive: true });
    for (const doc of [
      { configurations: [clean, secretCommand] },
      { configurations: [clean], custom: { DB_PASSWORD: PW } }
    ]) {
      const original = Buffer.from('\uFEFF' + JSON.stringify(doc, null, 2).replaceAll('\n', '\r\n'));
      writeFileSync(path, original);
      for (const action of [
        () => saveServerGroups(workspaceRoot, target, { local: ['web'] }, { dataDir }),
        () => upsertServerConfig(workspaceRoot, clean, { target, dataDir }),
        () => deleteServerConfig(workspaceRoot, 'web', { target, dataDir })
      ]) {
        assert.throws(action, { code: 'SENSITIVE_SERVER_CONFIG' });
        assert.deepEqual(readFileSync(path), original);
        assert.deepEqual(readdirSync(dirname(path)), [path.split(/[\\/]/).pop()]);
      }
    }
  });

  test('SA-09 ' + target + ' MCP 与环回控制服务均拒绝敏感配置，不回显', (t) =>
    withClient(t, async ({ call, request, workspaceRoot, launchJsonPath, privatePath }) => {
      const config = { ...clean, env: { DB_PASSWORD: PW, API_TOKEN: GH } };
      const mcp = await call('dev_server_configure', { target, config });
      const http = await request('/servers/configure', { body: { workspaceRoot, target, config } });
      assert.equal(mcp.isError, true);
      assert.equal(http.ok, false);
      assert.equal(http.code, 'SENSITIVE_SERVER_CONFIG');
      noSecrets([mcp, http]);
      assert.equal(existsSync(target === 'private' ? privatePath : launchJsonPath), false);
    }));
}

test('SA-09 私密配置初始化不写敏感路径，不穿越 servers 目录链接', async (t) => {
  const { root, dataDir, workspaceRoot } = fixture(t);
  const opened = [];
  const options = { dataDir, openFileFn: (file) => opened.push(file) };
  const sensitiveRoot = join(root, GH);
  mkdirSync(sensitiveRoot);
  await assert.rejects(openConfigFile(sensitiveRoot, 'private', options), { code: 'SENSITIVE_SERVER_CONFIG' });
  const outside = join(root, 'outside');
  mkdirSync(outside);
  symlinkSync(outside, join(dataDir, 'servers'), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(openConfigFile(workspaceRoot, 'private', options));
  assert.deepEqual(readdirSync(outside), []);
  assert.deepEqual(opened, []);
});

test('SA-09 旧配置照原值执行，临时环境变量仅本次使用，快照、分块日志与异常都安全', (t) =>
  withClient(t, async ({ call, request, workspaceRoot, launchJsonPath, replies, events, supervisor }) => {
    const old = { ...clean, env: { ...clean.env, DB_PASSWORD: PW } };
    mkdirSync(dirname(launchJsonPath), { recursive: true });
    const original = JSON.stringify({ configurations: [old, secretCommand] });
    writeFileSync(launchJsonPath, original);
    writeFileSync(join(workspaceRoot, 'emit.cjs'), [
      "const { MODE, API_TOKEN, DB_PASSWORD } = process.env;",
      "console.log(MODE + ':' + DB_PASSWORD.length + ':' + API_TOKEN.length);",
      "console.log('sqlcmd -P ' + DB_PASSWORD);",
      "console.log('raw ' + DB_PASSWORD);",
      "process.stdout.write('x'.repeat(4081) + ' ' + API_TOKEN.slice(0, 13));",
      "setTimeout(() => { console.log(API_TOKEN.slice(13)); process.stderr.write('tail ' + DB_PASSWORD); process.exitCode = 1; }, 150);"
    ].join('\n'));
    const configured = await call('dev_server_configure', { target: 'private', config: { ...clean, name: 'another' } });
    const listed = await call('dev_server_list', {});
    const started = await call('dev_server_start', { name: 'web', env: { API_TOKEN: GH }, waitForReady: true });
    const logs = await call('dev_server_logs', { name: 'web' });
    const stopped = await call('dev_server_stop', { name: 'web' });
    const missing = await call('dev_server_start', { name: GH });
    const direct = await request('/servers/start', { body: { workspaceRoot, name: GH } });
    assert.equal(configured.structuredContent.saved, true);
    assert.ok(listed.structuredContent.servers.some((s) => s.name === 'web'));
    assert.equal(started.structuredContent.server.status, 'crashed');
    assert.equal(started.structuredContent.server.exitCode, 1);
    assert.equal(logs.structuredContent.lines[0].text, 'dev:' + PW.length + ':' + GH.length);
    assert.equal(logs.structuredContent.lines.length, 5);
    assert.equal(missing.isError, true);
    assert.equal(direct.ok, false);
    assert.equal(readFileSync(launchJsonPath, 'utf8'), original);
    noSecrets([configured, listed, started, logs, stopped, missing, replies, events, supervisor.getLogs(workspaceRoot, 'web')]);
  }));

test('SA-09 环形日志按流拼完再清洗，处理私钥多行、ANSI、截断、超长行与过滤', () => {
  const buf = createLogBuffer();
  const first = buf.push('stderr', 'x'.repeat(4081) + ' ' + GH.slice(0, 14));
  const other = buf.push('stdout', 'normal\r\n');
  const last = buf.push('stderr', GH.slice(14) + '\n');
  buf.push('stdout', 'sqlcmd -P \x1b[31m' + PW + '\x1b[0m\n');
  buf.push('stderr', '-----BEGIN RSA ' + 'PRIVATE KEY-----\n');
  buf.push('stderr', PEM + '\n-----END RSA ' + 'PRIVATE KEY-----\n');
  buf.push('stderr', 'x'.repeat(300000) + ' ' + GH.slice(0, 14));
  buf.push('stderr', GH.slice(14) + '\nnormal tail\n');
  assert.deepEqual(first, []);
  assert.equal(other[0].text, 'normal');
  assert.equal(last.length, 1);
  assert.equal(buf.query({ tail: 1 })[0].text, 'normal tail');
  assert.equal(buf.query({ grep: GH.slice(4, 12) }).length, 0);
  noSecrets([buf.query(), buf.stats(), first, last]);
});

test('SA-09 旧 Sidecar 的启动异常、组启停和工具错误在摘要与结构化出口再检查', (t) =>
  withClient(t, async ({ call }) => {
    const failure = await call('dev_server_start', { group: 'local' });
    const stopped = await call('dev_server_stop', { group: 'local' });
    const missing = await call('dev_server_list', {});
    const invalid = await call('dev_server_configure', { target: GH, config: clean });
    assert.equal(failure.isError, true);
    assert.equal(stopped.structuredContent.stopped.length, 1);
    assert.equal(missing.isError, true);
    assert.equal(invalid.isError, true);
    noSecrets([failure, stopped, missing, invalid]);
  }, {
    sidecarRequestFn: async (path) => {
      if (path === '/servers/start') return {
        ok: true, data: { ok: false, failed: { name: 'api', error: 'x'.repeat(207) + ' ' + GH }, servers: [{ config: secretCommand }] }
      };
      if (path === '/servers/stop') return { ok: true, data: { stopped: [GH], servers: [{ config: secretCommand }] } };
      throw new Error('sqlcmd -P ' + PW);
    }
  }));

test('SA-09 摘要的 200/320 字预算和占用进程的 240 字预算都在脱敏后执行', async () => {
  const listed = formatDevServerListSummary({ servers: [{ name: 'api', error: 'x'.repeat(165) + ' ' + GH }] });
  const logs = formatDevServerLogsResult({ lines: [{ stream: 'stderr', text: 'x'.repeat(285) + ' ' + GH }] });
  const owner = await findPortOwner(3456, {
    platform: 'win32',
    execFileAsyncFn: async (file) => ({
      netstat: 'TCP 127.0.0.1:3456 0.0.0.0:0 LISTENING 1444',
      tasklist: '"node.exe","1444"',
      'powershell.exe': 'node ' + 'x'.repeat(220) + ' ' + GH
    })[file]
  });
  assert.match(owner.commandSummary, /^node /);
  assert.equal(logs.alertCount, 1);
  noSecrets([listed, logs.text, owner]);
});

test('SA-09 探测候选名称先检查完整值，禁止将令牌片段当服务名', (t) => {
  const { workspaceRoot } = fixture(t);
  writeFileSync(join(workspaceRoot, 'package.json'), JSON.stringify({ name: 'x'.repeat(48) + '-' + GH, scripts: { dev: 'vite' } }));
  noSecrets(detectWorkspaceServers(workspaceRoot));
});

test('SA-09 清洗备份精确保留参数、引号与其他字段，不能定位时报告失败', () => {
  const doc = {
    configurations: [
      { ...secretCommand, runtimeExecutable: 'tools dir/sqlcmd.exe' },
      { ...clean, runtimeArgs: ['run', '--password=' + PW, 'foo "keep" bar', '--keep', 'a; b'] },
      { ...clean, runtimeArgs: ['run', '--password', PW + ' with spaces', '--other', 'raw value'] },
      { ...clean, runtimeArgs: ['-p', '8080', 'a;b'] },
      { ...clean, runtimeArgs: ['--token', GH, '--password', PW] }
    ],
    custom: { name: 'untouched' }
  };
  const before = structuredClone(doc);
  const res = inspectServerPayload(doc, { preserveArguments: true });
  assert.equal(Boolean(res.failed), false);
  assert.deepEqual(doc, before);
  noSecrets(res.value);
  assert.deepEqual(res.value.configurations[0].runtimeArgs, ['-Q', 'select 1; select 2', '-P', '[已脱敏:口令]']);
  assert.deepEqual(res.value.configurations[1].runtimeArgs,
    ['run', '--password=[已脱敏:口令]', 'foo "keep" bar', '--keep', 'a; b']);
  assert.deepEqual(res.value.configurations[2].runtimeArgs,
    ['run', '--password', '[已脱敏:口令]', '--other', 'raw value']);
  assert.deepEqual(res.value.configurations[3], doc.configurations[3]);
  assert.deepEqual(res.value.configurations[4].runtimeArgs, ['--token', '[已脱敏:令牌]', '--password', '[已脱敏:口令]']);
  assert.deepEqual(res.value.custom, doc.custom);
  assert.equal(inspectServerPayload(res.value, { preserveArguments: true }).count, 0);
  const unsafe = { ...secretCommand, runtimeArgs: ['-P', 5566778899] };
  assert.equal(inspectServerPayload(unsafe, { preserveArguments: true }).failed, true);
});

test('SA-09 控制码不能把令牌拆成明文残片，清空日志不应暴露残行后缀', () => {
  const split = GH.slice(0, 25) + '\x1b[31m' + GH.slice(25);
  const buf = createLogBuffer();
  const input = { text: split, error: 'sqlcmd -P \r' + PW };
  noSecrets(inspectServerPayload(input).value);
  buf.push('stdout', split + '\n' + input.error + '\n' + GH.slice(0, 12) + '\r' + GH.slice(12) + '\n');
  noSecrets(buf.query());
  buf.push('stdout', GH.slice(0, 12));
  buf.clear();
  buf.push('stdout', GH.slice(12) + '\n');
  noSecrets(buf.query());
});

test('SA-04 memory_get 的旧宿主、来源和文件路径不从两种 MCP 结果回显', (t) =>
  withClient(t, async ({ call, dataDir, root }) => {
    const { id } = upsertProjectMemory({ scope: 'global', title: '合成条目', guidance: '正常正文' }, { dataDir });
    const db = openEvolutionDb({ dataDir });
    try {
      db.prepare('UPDATE project_memories SET hosts_json=?, file_path=?, external_ref=? WHERE id=?')
        .run(JSON.stringify([GH]), join(root, GH + '.md'), GH, id);
    } finally {
      db.close();
    }
    const res = await call('memory_get', { ids: [id] });
    assert.equal(res.structuredContent.items[0].body, '正常正文');
    noSecrets([res.content, res.structuredContent]);
  }));
