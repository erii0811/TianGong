/**
 * 天工 DSH W3-S2 P4 开发服务器工具层与 RPC 路由单测套件
 * - 静态红线：校验 tools.mjs 与 dev-servers-rpc.mjs 不含明文凭据、不触碰 .tiangong 写入路径、严格遵守 DSH JSON Schema 子集
 * - 模型工具（src/dsh/dev-servers/tools.mjs）：5 工具注册、冲突跳过、逆序注销、presentCall 不回显 env 明文值、默认工作区解析、全套真实子进程 CRUD/启停/日志闭环
 * - RPC 路由（src/dsh/rpc/dev-servers-rpc.mjs）：经 carrier.mjs 完整分发 5 个 DEV_SERVER_RPC_METHODS、loopback 403 守卫、AbortSignal 提前与运行中取消、未知方法、错误码保留与全量脱敏
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEV_SERVER_RPC_METHODS,
  DEV_SERVER_TOOL_NAMES,
  RPC_CHANNELS,
} from '../src/dsh/shared/constants.mjs';
import { findCredentials, STRUCTURAL_CREDENTIAL_RULE_IDS } from '../src/upstream/privacy-redact.mjs';
import {
  DEV_SERVER_ERROR_CODES,
  resolveDevServerConfigPaths,
} from '../src/dsh/dev-servers/config.mjs';
import { isPortOpen } from '../src/dsh/dev-servers/ports.mjs';
import { createDevServerSupervisor } from '../src/dsh/dev-servers/supervisor.mjs';
import {
  createDevServerToolDefinitions,
  installDevServerTools,
} from '../src/dsh/dev-servers/tools.mjs';
import { callTiangongRpc } from '../src/dsh/rpc/carrier.mjs';
import {
  createDevServersRpcHandler,
  installDevServersRpc,
} from '../src/dsh/rpc/dev-servers-rpc.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

function makeTestCredentials() {
  return {
    sk: ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-'),
    bidiSk: ['sk', '\u202Eproj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-'),
    ghp: ['ghp', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('_'),
    bidiGhp: ['ghp', '\u202E9a8b7c6d5e4f3g2h1j0k1l2m'].join('_'),
    pass: ['My', 'S3cr3t', 'Pass!99'].join(''),
  };
}

async function withTempDir(prefix, fn) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      await new Promise((r) => setTimeout(r, 80));
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup failure
      }
    }
  }
}

function getFreePort() {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      server.close((err) => {
        if (err) reject(err);
        else resolvePort(port);
      });
    });
  });
}

function writeTempHttpServerScript(filePath) {
  const script = `
import http from 'node:http';
const port = Number(process.env.TEST_PORT || process.argv[2] || 0);
const tag = process.env.TEST_TAG || 'srv';
const runtimeSecret = process.env.RUNTIME_TOKEN || '';
const plainSecret = process.env.PLAIN_CUSTOM_SECRET || '';
const leak = process.env.LEAK_LINE || '';
const bidiLeak = process.env.BIDI_LEAK_LINE || '';
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      tag,
      hasRuntimeToken: Boolean(runtimeSecret),
      runtimeTokenLen: runtimeSecret.length,
      hasPlainSecret: Boolean(plainSecret),
      plainSecretLen: plainSecret.length,
    }));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : port;
  if (leak) console.log(leak);
  if (bidiLeak) console.log(bidiLeak);
  console.log(\`[\${tag}] ready at \\u001b[36mhttp://127.0.0.1:\${actualPort}/health\\u001b[0m\`);
});
setInterval(() => {}, 10000);
`;
  writeFileSync(filePath, script.trimStart(), 'utf8');
}

function httpGetJson(url) {
  return new Promise((resolveResp, reject) => {
    http.get(url, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { body += chunk; });
      res.on('end', () => {
        try {
          resolveResp({ status: res.statusCode, body: JSON.parse(body) });
        } catch (err) {
          reject(err);
        }
      });
    }).on('error', reject);
  });
}

function createMockHostContext({ services = {} } = {}) {
  const routes = new Map();
  const tools = new Map();
  const unregisterOrder = [];
  const warnings = [];
  const serviceMap = new Map(Object.entries(services));

  const connection = {
    fetch: {
      register(route) {
        routes.set(route.path, route);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          if (routes.get(route.path) === route) routes.delete(route.path);
        };
      },
    },
  };
  serviceMap.set('connection', connection);

  if (!serviceMap.has('tools')) {
    serviceMap.set('tools', {
      registered: (name) => tools.has(name),
      get: (name) => tools.get(name),
      listTools: () => [...tools.keys()],
      register(def) {
        tools.set(def.name, def);
        let active = true;
        return () => {
          if (!active) return;
          active = false;
          unregisterOrder.push(def.name);
          if (tools.get(def.name) === def) tools.delete(def.name);
        };
      },
      unregister(name) {
        unregisterOrder.push(name);
        return tools.delete(name);
      },
    });
  }

  return {
    connection,
    routes,
    tools,
    unregisterOrder,
    warnings,
    get(key) {
      return serviceMap.get(key);
    },
    logger() {
      return {
        warn(msg) {
          warnings.push(String(msg));
        },
      };
    },
  };
}

function makeMockRequest({
  host = '127.0.0.1:9863',
  origin = 'http://127.0.0.1:9863',
  method = 'POST',
  contentType = 'application/json',
  body = '',
  signal,
} = {}) {
  const headersMap = new Map();
  if (host !== null && host !== undefined) headersMap.set('host', host);
  if (origin !== null && origin !== undefined) headersMap.set('origin', origin);
  if (contentType !== null && contentType !== undefined) headersMap.set('content-type', contentType);
  return {
    method,
    signal,
    headers: {
      get(headerName) {
        return headersMap.get(String(headerName).toLowerCase()) ?? null;
      },
    },
    async json() {
      return JSON.parse(body);
    },
  };
}

function makeRpcEnvelope(endpoint, method, payload = {}, rpcId = 'rpc-w3-ds') {
  return JSON.stringify({
    type: 'client-request',
    rpcId,
    method: endpoint,
    payload: { method, payload },
  });
}

function createClientConnectionForCtx(ctx) {
  return {
    rpc: {
      async call(carrierPath, endpoint, callPayload, signal) {
        assert.equal(carrierPath, '/api');
        const target = ctx.routes.get(`/api/${endpoint}`);
        assert.ok(target, `Missing route /api/${endpoint}`);
        const res = await target.fetch(makeMockRequest({
          host: '127.0.0.1:9863',
          origin: 'http://127.0.0.1:9863',
          body: makeRpcEnvelope(endpoint, callPayload.method, callPayload.payload, 'rpc-w3-call'),
          signal,
        }));
        assert.equal(res.status, 200);
        const env = await res.json();
        return env.result;
      },
    },
  };
}

describe('W3-S2 静态红线与 DSH JSON Schema 子集校验', () => {
  it('tools.mjs 与 dev-servers-rpc.mjs 不含明文凭据且遵守 DSH assertToolDefinition 受限 Schema', () => {
    for (const relPath of ['src/dsh/dev-servers/tools.mjs', 'src/dsh/rpc/dev-servers-rpc.mjs']) {
      const text = readFileSync(join(REPO_ROOT, relPath), 'utf8');
      const hits = findCredentials(text, { only: STRUCTURAL_CREDENTIAL_RULE_IDS });
      assert.deepEqual(hits, [], `${relPath} must not contain plaintext credentials`);
      assert.equal(/\b(writeFileSync|atomicWriteFileSync|withFileLockSync)\b/.test(text), false);
    }

    const forbiddenKeywords = new Set([
      'minLength',
      'maxLength',
      'minimum',
      'maximum',
      'minItems',
      'maxItems',
      'pattern',
      'format',
    ]);
    const assertRestrictedSchema = (node, loc) => {
      if (!node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        node.forEach((item, idx) => assertRestrictedSchema(item, `${loc}[${idx}]`));
        return;
      }
      for (const [k, v] of Object.entries(node)) {
        assert.equal(forbiddenKeywords.has(k), false, `Forbidden DSH JSON Schema keyword "${k}" at ${loc}`);
        assertRestrictedSchema(v, `${loc}.${k}`);
      }
    };

    const defs = createDevServerToolDefinitions();
    assert.deepEqual(defs.map((d) => d.name), [...DEV_SERVER_TOOL_NAMES]);
    for (const def of defs) {
      assert.equal(def.host, 'independent');
      assert.equal(typeof def.description, 'string');
      assert.ok(def.description.length > 0);
      assert.equal(typeof def.execute, 'function');
      assert.equal(typeof def.presentCall, 'function');
      assert.equal(typeof def.output?.render, 'function');
      assertRestrictedSchema(def.parameters, `${def.name}.parameters`);
      assertRestrictedSchema(def.output.schema, `${def.name}.output.schema`);
    }
  });
});

describe('src/dsh/dev-servers/tools.mjs — 工具注册、冲突跳过、presentCall 脱敏与全生命周期', () => {
  it('支持缺失 tools 降级、命名冲突跳过与幂等逆序注销', async () => {
    const missingCtx = createMockHostContext({ services: { tools: null } });
    const noopDispose = installDevServerTools(missingCtx);
    assert.equal(typeof noopDispose, 'function');
    assert.ok(missingCtx.warnings.some((w) => w.includes('unavailable')));
    noopDispose();
    noopDispose();

    const supervisor = createDevServerSupervisor();
    try {
      const hostCtx = createMockHostContext();
      // 预占 dev_server_start 模拟命名冲突
      hostCtx.tools.set('dev_server_start', { name: 'dev_server_start', existing: true });

      const disposePartial = installDevServerTools(hostCtx, { supervisor });
      assert.equal(hostCtx.tools.get('dev_server_start').existing, true, 'conflicting tool must be preserved');
      assert.ok(hostCtx.warnings.some((w) => w.includes('dev_server_start')));
      assert.equal(hostCtx.tools.has('dev_server_list'), true);
      assert.equal(hostCtx.tools.has('dev_server_configure'), true);
      assert.equal(hostCtx.tools.has('dev_server_stop'), true);
      assert.equal(hostCtx.tools.has('dev_server_logs'), true);

      // 逆序注销且幂等
      disposePartial();
      disposePartial();
      assert.deepEqual(hostCtx.unregisterOrder, [
        'dev_server_logs',
        'dev_server_stop',
        'dev_server_configure',
        'dev_server_list',
      ]);
      assert.equal(hostCtx.tools.has('dev_server_list'), false);
      assert.equal(hostCtx.tools.has('dev_server_start'), true);

      // listTools 返回 Map/Set 时同样能检出冲突
      const registeredSet = new Set(['dev_server_list']);
      const unregisteredNames = [];
      const setToolsCtx = {
        warnings: [],
        logger() {
          return { warn: (m) => this.warnings.push(m) };
        },
        tools: {
          listTools: () => registeredSet,
          register(def) {
            registeredSet.add(def.name);
            return () => {
              unregisteredNames.push(def.name);
              registeredSet.delete(def.name);
            };
          },
        },
      };
      const disposeSet = installDevServerTools(setToolsCtx, { supervisor });
      assert.equal(unregisteredNames.length, 0);
      disposeSet();
      assert.deepEqual(unregisteredNames, [
        'dev_server_logs',
        'dev_server_stop',
        'dev_server_start',
        'dev_server_configure',
      ]);
    } finally {
      await supervisor.dispose();
    }
  });

  it('presentCall 严禁回显 env 明文值（仅展示键名），且不篡改调用方入参并脱敏 Bidi/凭据', () => {
    const creds = makeTestCredentials();
    const defs = createDevServerToolDefinitions();
    const byName = Object.fromEntries(defs.map((d) => [d.name, d]));

    const plainCustomSecret = 'SuperPlainUnpatternedSecret_987654321!';
    const rawStartArgs = {
      workspaceRoot: '/tmp/ws',
      id: 'api',
      env: {
        API_TOKEN: creds.sk,
        PLAIN_CUSTOM_SECRET: plainCustomSecret,
        BIDI_KEY: creds.bidiGhp,
      },
      timeoutMs: 8000,
    };
    const startCard = byName.dev_server_start.presentCall(rawStartArgs);
    assert.equal(startCard.card, 'generic');
    assert.equal(startCard.kind, 'other');
    const serializedStart = JSON.stringify(startCard);
    assert.equal(serializedStart.includes(plainCustomSecret), false, 'presentCall must never echo plain env values');
    assert.equal(serializedStart.includes(creds.sk), false);
    assert.equal(serializedStart.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(serializedStart.includes('9a8b7c6d5e4f3g2h1j0k1l2m'), false);
    assert.equal('env' in startCard.rawInput, false);
    assert.deepEqual(startCard.rawInput.envKeys, ['API_TOKEN', 'PLAIN_CUSTOM_SECRET', 'BIDI_KEY']);
    assert.ok(startCard.title.includes('API_TOKEN'));
    assert.ok(startCard.title.includes('PLAIN_CUSTOM_SECRET'));
    assert.ok(startCard.title.includes('BIDI_KEY'));
    // 未篡改调用方参数
    assert.equal(rawStartArgs.env.PLAIN_CUSTOM_SECRET, plainCustomSecret);
    assert.equal(rawStartArgs.env.API_TOKEN, creds.sk);

    // 畸形 env 字符串也绝不回显
    const badEnvStartCard = byName.dev_server_start.presentCall({ id: 'api', env: creds.sk });
    assert.equal(JSON.stringify(badEnvStartCard).includes(creds.sk), false);
    assert.equal('env' in badEnvStartCard.rawInput, false);

    // configure presentCall 同样剥离 server.env 值仅留 envKeys，并保留原输入不变
    const rawCfgArgs = {
      action: 'upsert',
      server: {
        id: 'api',
        command: 'node',
        env: {
          CUSTOM_TOKEN: plainCustomSecret,
          LEAK_SK: creds.sk,
        },
      },
    };
    const cfgCard = byName.dev_server_configure.presentCall(rawCfgArgs);
    const serializedCfg = JSON.stringify(cfgCard);
    assert.equal(serializedCfg.includes(plainCustomSecret), false);
    assert.equal(serializedCfg.includes(creds.sk), false);
    assert.equal('env' in cfgCard.rawInput.server, false);
    assert.deepEqual(cfgCard.rawInput.server.envKeys, ['CUSTOM_TOKEN', 'LEAK_SK']);
    assert.equal(rawCfgArgs.server.env.CUSTOM_TOKEN, plainCustomSecret);

    // logs presentCall 先脱敏后截断，防半截凭据泄露
    const logsCard = byName.dev_server_logs.presentCall({
      id: 'api',
      query: `${'A'.repeat(35)} ${creds.bidiSk}`,
    });
    assert.equal(JSON.stringify(logsCard).includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.equal(JSON.stringify(logsCard).includes(creds.sk), false);
  });

  it('按 workingDirectory / exec / defaultWorkspaceRoot 优先级解析工作区并拦截非法注入', async () => {
    await withTempDir('tg-ds-ws-res-', async (tmp) => {
      const wsSession = join(tmp, 'ws-session');
      const wsDefault = join(tmp, 'ws-default');
      const wsOverride = join(tmp, 'ws-override');
      mkdirSync(wsSession, { recursive: true });
      mkdirSync(wsDefault, { recursive: true });
      mkdirSync(wsOverride, { recursive: true });

      const supervisor = createDevServerSupervisor();
      try {
        await supervisor.configure(wsSession, { server: { id: 'from-session', command: 'node' } });
        await supervisor.configure(wsDefault, { server: { id: 'from-default', command: 'node' } });
        await supervisor.configure(wsOverride, { server: { id: 'from-override', command: 'node' } });

        const observed = [];
        const sessionObj = { id: 'sess-w3-1' };
        const hostCtx = createMockHostContext({
          services: {
            workingDirectory: {
              get(target) {
                return target === sessionObj ? wsSession : '';
              },
            },
          },
        });

        const dispose = installDevServerTools(hostCtx, {
          supervisor,
          defaultWorkspaceRoot: () => wsDefault,
          onWorkspaceResolved: (ws) => observed.push(ws),
        });

        try {
          const listTool = hostCtx.tools.get('dev_server_list');

          // 1. args.workspaceRoot 最高优先级
          const resOverride = await listTool.execute({ workspaceRoot: wsOverride }, { agent: { session: sessionObj } });
          assert.deepEqual(resOverride.servers.map((s) => s.id), ['from-override']);
          assert.equal(observed[0], wsSession);

          // 2. 省略 workspaceRoot -> 从 session workingDirectory 解析
          const resSession = await listTool.execute({}, { agent: { session: sessionObj } });
          assert.deepEqual(resSession.servers.map((s) => s.id), ['from-session']);

          // 3. 无 session 时回退 exec.cwd -> 最后回退 defaultWorkspaceRoot
          const resDefault = await listTool.execute({}, {});
          assert.deepEqual(resDefault.servers.map((s) => s.id), ['from-default']);

          // 4. Bidi / 空字节注入 workspaceRoot 不得被剥离后放行，必须抛 PATH_VIOLATION
          await assert.rejects(
            () => listTool.execute({ workspaceRoot: `${wsOverride}\u202E` }, {}),
            (err) => err?.code === DEV_SERVER_ERROR_CODES.PATH_VIOLATION,
          );
        } finally {
          dispose();
        }

        // 5. workingDirectory.defaultDirectory 兜底解析
        const defaultDirCtx = createMockHostContext({
          services: {
            workingDirectory: {
              defaultDirectory: () => wsDefault,
            },
          },
        });
        const disposeDefaultDir = installDevServerTools(defaultDirCtx, { supervisor });
        try {
          const resFromDefaultDir = await defaultDirCtx.tools.get('dev_server_list').execute({}, {});
          assert.deepEqual(resFromDefaultDir.servers.map((s) => s.id), ['from-default']);
        } finally {
          disposeDefaultDir();
        }

        // 6. 全部工作区来源均为空时抛 WORKSPACE_REQUIRED
        const emptyCtx = createMockHostContext();
        const disposeEmpty = installDevServerTools(emptyCtx, { supervisor });
        try {
          await assert.rejects(
            () => emptyCtx.tools.get('dev_server_list').execute({}, {}),
            (err) => err?.code === DEV_SERVER_ERROR_CODES.WORKSPACE_REQUIRED,
          );
        } finally {
          disposeEmpty();
        }
      } finally {
        await supervisor.dispose();
      }
    });
  });

  it('5 个 dev_server_* 工具完整闭环：list(含自动探测) -> configure(密钥拒止+只读保护) -> 真实 Node 进程 start(含临时env与Abort) -> logs -> stop -> dispose', async () => {
    await withTempDir('tg-ds-tools-e2e-', async (tmp) => {
      const ws = join(tmp, 'ws');
      mkdirSync(join(ws, '.tiangong'), { recursive: true });
      const scriptPath = join(ws, 'server.mjs');
      writeTempHttpServerScript(scriptPath);
      writeFileSync(join(ws, 'package.json'), JSON.stringify({
        name: 'demo-app',
        scripts: { dev: 'vite', preview: 'vite preview' },
      }), 'utf8');

      const paths = resolveDevServerConfigPaths(ws);
      const legacyContent = JSON.stringify({
        servers: [{ id: 'dev', command: 'npm', args: ['run', 'dev'], port: 5173 }],
      }, null, 2);
      writeFileSync(paths.legacyConfigPath, legacyContent, 'utf8');
      if (process.platform !== 'win32') {
        chmodSync(paths.legacyConfigPath, 0o444);
      }
      const beforeLegacyStat = statSync(paths.legacyConfigPath);
      const beforeLegacyBytes = readFileSync(paths.legacyConfigPath, 'utf8');

      const port = await getFreePort();
      const creds = makeTestCredentials();
      const plainCustomSecret = 'PlainRuntimeSecretNotPatterned_9988';
      const supervisor = createDevServerSupervisor();
      const sessionObj = { id: 'sess-e2e' };
      const hostCtx = createMockHostContext({
        services: {
          workingDirectory: {
            get: (target) => (target === sessionObj ? ws : ''),
          },
        },
      });
      const disposeTools = installDevServerTools(hostCtx, { supervisor });

      try {
        const execCtx = { agent: { session: sessionObj } };
        const tool = (name) => hostCtx.tools.get(name);

        // 1. dev_server_list (含 includeDetected)
        const list1 = await tool('dev_server_list').execute({ includeDetected: true }, execCtx);
        assert.deepEqual(list1.servers.map((s) => s.id), ['dev']);
        assert.equal(list1.servers[0].readOnlySource, true);
        assert.deepEqual(list1.detected.map((d) => d.id), ['preview']);
        const listText = tool('dev_server_list').output.render({}, list1)[0].text;
        assert.ok(listText.includes('dev [stopped]'));
        assert.ok(listText.includes('preview'));

        // 2. dev_server_configure 密钥拒止、路径越界与只读 .tiangong/launch.json 保护
        await assert.rejects(
          () => tool('dev_server_configure').execute({
            action: 'upsert',
            server: {
              id: 'bad-secret',
              command: 'node',
              args: ['--token', creds.bidiSk],
              env: { SECRET: creds.sk },
            },
          }, execCtx),
          (err) => {
            assert.equal(err?.code, DEV_SERVER_ERROR_CODES.SECRET_DETECTED);
            assert.equal(String(err.message).includes(creds.sk), false);
            assert.equal(JSON.stringify(err.details || {}).includes(creds.sk), false);
            return true;
          },
        );

        await assert.rejects(
          () => tool('dev_server_configure').execute({
            action: 'upsert',
            server: { id: 'bad-cwd', command: 'node', cwd: '../escape' },
          }, execCtx),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.PATH_VIOLATION,
        );

        await assert.rejects(
          () => tool('dev_server_configure').execute({ action: 'delete', id: 'dev' }, execCtx),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.READ_ONLY_SOURCE,
        );

        // 正常写入 .tiangong-dsh/launch.json
        const cfgRes = await tool('dev_server_configure').execute({
          action: 'upsert',
          server: {
            id: 'web',
            name: 'Node HTTP Test',
            command: process.execPath,
            args: [scriptPath, String(port)],
            cwd: '.',
            port,
            readyUrl: `http://127.0.0.1:${port}/health`,
            env: { TEST_TAG: 'w3-tools' },
          },
        }, execCtx);
        assert.equal(cfgRes.action, 'upsert');
        assert.equal(cfgRes.server.id, 'web');
        assert.equal('env' in cfgRes.server, false);
        assert.deepEqual(cfgRes.server.envKeys, ['TEST_TAG']);
        assert.equal(existsSync(paths.configPath), true);
        assert.ok(tool('dev_server_configure').output.render({}, cfgRes)[0].text.includes('web'));

        // 3. dev_server_start 已取消 AbortSignal 提前拦截
        const preAborted = new AbortController();
        preAborted.abort();
        await assert.rejects(
          () => tool('dev_server_start').execute({ id: 'web' }, { ...execCtx, signal: preAborted.signal }),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.CANCELLED || err?.name === 'AbortError',
        );

        // 真实启动 Node 子进程并传临时 env（含凭据与非模式明文秘密）
        const startArgs = {
          id: 'web',
          timeoutMs: 8000,
          env: {
            RUNTIME_TOKEN: creds.sk,
            PLAIN_CUSTOM_SECRET: plainCustomSecret,
            LEAK_LINE: `leak=${creds.ghp}`,
            BIDI_LEAK_LINE: `bidi=${creds.bidiSk}`,
          },
        };
        const startCard = tool('dev_server_start').presentCall(startArgs);
        assert.equal(JSON.stringify(startCard).includes(plainCustomSecret), false);
        assert.equal(JSON.stringify(startCard).includes(creds.sk), false);

        const startRes = await tool('dev_server_start').execute(startArgs, execCtx);
        assert.equal(startRes.ready, true);
        assert.equal(startRes.url, `http://127.0.0.1:${port}/health`);
        assert.equal(startRes.server.status, 'running');
        assert.ok(Number.isInteger(startRes.server.pid) && startRes.server.pid > 0);
        assert.equal(JSON.stringify(startRes).includes(creds.sk), false);
        assert.equal(JSON.stringify(startRes).includes(plainCustomSecret), false);
        assert.equal('env' in startRes.server, false);

        // 磁盘未落盘临时 env
        const diskLaunch = readFileSync(paths.configPath, 'utf8');
        assert.equal(diskLaunch.includes('RUNTIME_TOKEN'), false);
        assert.equal(diskLaunch.includes(plainCustomSecret), false);
        assert.equal(diskLaunch.includes(creds.sk), false);

        // 真实 HTTP 验证进程已收到内存临时 env
        const health = await httpGetJson(`http://127.0.0.1:${port}/health`);
        assert.equal(health.status, 200);
        assert.equal(health.body.tag, 'w3-tools');
        assert.equal(health.body.hasRuntimeToken, true);
        assert.equal(health.body.runtimeTokenLen, creds.sk.length);
        assert.equal(health.body.hasPlainSecret, true);
        assert.equal(health.body.plainSecretLen, plainCustomSecret.length);

        // 4. dev_server_logs 读取、过滤与全量脱敏
        const logsAll = await tool('dev_server_logs').execute({ id: 'web', tail: 50 }, execCtx);
        assert.equal(logsAll.id, 'web');
        assert.equal(logsAll.status, 'running');
        const joinedLogs = logsAll.lines.map((l) => l.text).join('\n');
        assert.equal(joinedLogs.includes(creds.ghp), false);
        assert.equal(joinedLogs.includes(creds.sk), false);
        assert.equal(joinedLogs.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
        assert.equal(joinedLogs.includes('[已脱敏:'), true);
        const logsRenderText = tool('dev_server_logs').output.render({}, logsAll)[0].text;
        assert.equal(logsRenderText.includes(creds.ghp), false);
        assert.equal(logsRenderText.includes('[已脱敏:'), true);

        const logsFiltered = await tool('dev_server_logs').execute({ id: 'web', tail: 10, query: 'ready' }, execCtx);
        assert.equal(logsFiltered.lines.length, 1);
        assert.ok(logsFiltered.lines[0].text.includes('ready at'));

        // tail=0 返回空行列表但保留 totalLines；非法 tail=-1 抛 VALIDATION
        const logsZero = await tool('dev_server_logs').execute({ id: 'web', tail: 0 }, execCtx);
        assert.equal(logsZero.lines.length, 0);
        assert.ok(logsZero.totalLines >= 1);
        await assert.rejects(
          () => tool('dev_server_logs').execute({ id: 'web', tail: -1 }, execCtx),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.VALIDATION,
        );
        await assert.rejects(
          () => tool('dev_server_configure').execute({ action: 'bogus', id: 'web' }, execCtx),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.VALIDATION,
        );

        // 5. dev_server_stop 清理进程树
        const stopRes = await tool('dev_server_stop').execute({ id: 'web' }, execCtx);
        assert.equal(stopRes.stopped, true);
        assert.equal(stopRes.server.status, 'stopped');
        assert.equal(stopRes.server.pid, null);
        assert.equal(await isPortOpen(port, { timeoutMs: 300 }), false);

        // 6. 删除 .tiangong-dsh 条目并验证 .tiangong/launch.json 丝毫未改
        const delRes = await tool('dev_server_configure').execute({ action: 'delete', id: 'web' }, execCtx);
        assert.equal(delRes.action, 'delete');
        assert.equal(delRes.deletedId, 'web');
        assert.equal(readFileSync(paths.legacyConfigPath, 'utf8'), beforeLegacyBytes);
        assert.equal(statSync(paths.legacyConfigPath).mtimeMs, beforeLegacyStat.mtimeMs);
      } finally {
        if (process.platform !== 'win32') {
          chmodSync(paths.legacyConfigPath, 0o644);
        }
        disposeTools();
        assert.equal(hostCtx.tools.size, 0);
        await supervisor.dispose();
      }
    });
  });
});

describe('src/dsh/rpc/dev-servers-rpc.mjs — Carrier RPC 分发、Loopback 403 守卫、取消与错误脱敏', () => {
  it('经 carrier.mjs 完整分发 5 个 DEV_SERVER_RPC_METHODS，校验真实进程生命周期与错误码保留', async () => {
    await withTempDir('tg-ds-rpc-', async (tmp) => {
      const ws = join(tmp, 'ws');
      mkdirSync(join(ws, '.tiangong'), { recursive: true });
      const scriptPath = join(ws, 'server.mjs');
      writeTempHttpServerScript(scriptPath);
      writeFileSync(join(ws, 'package.json'), JSON.stringify({
        name: 'rpc-demo',
        scripts: { dev: 'vite', serve: 'astro dev' },
      }), 'utf8');

      const paths = resolveDevServerConfigPaths(ws);
      writeFileSync(paths.legacyConfigPath, JSON.stringify({
        servers: [{ id: 'dev', command: 'npm', args: ['run', 'dev'], port: 5173 }],
      }), 'utf8');

      const port = await getFreePort();
      const creds = makeTestCredentials();
      const supervisor = createDevServerSupervisor();
      const hostCtx = createMockHostContext();
      const disposeRpc = installDevServersRpc(hostCtx, {
        supervisor,
        defaultWorkspaceRoot: () => ws,
      });

      const route = hostCtx.routes.get('/api/tiangong-dsh/dev-servers');
      assert.ok(route, 'must mount /api/tiangong-dsh/dev-servers');
      const clientConn = createClientConnectionForCtx(hostCtx);

      try {
        // 1. devServers.list (省略 workspaceRoot 走 defaultWorkspaceRoot)
        const listed = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.list, {
          includeDetected: true,
        });
        assert.equal(listed.ok, true);
        assert.deepEqual(listed.value.servers.map((s) => s.id), ['dev']);
        assert.deepEqual(listed.value.detected.map((d) => d.id), ['serve']);

        // 2. 错误码保留：secret-detected（含 details.fields）、readonly-source、path-violation、invalid-url
        const secErr = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.configure, {
          action: 'upsert',
          server: { id: 'sec', command: 'node', env: { TOKEN: creds.sk } },
        });
        assert.equal(secErr.ok, false);
        assert.equal(secErr.error.code, DEV_SERVER_ERROR_CODES.SECRET_DETECTED);
        assert.deepEqual(secErr.error.details.fields, ['env']);
        assert.equal(JSON.stringify(secErr).includes(creds.sk), false);

        const roErr = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.configure, {
          action: 'delete',
          id: 'dev',
        });
        assert.equal(roErr.ok, false);
        assert.equal(roErr.error.code, DEV_SERVER_ERROR_CODES.READ_ONLY_SOURCE);

        const pathErr = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.configure, {
          action: 'upsert',
          server: { id: 'esc', command: 'node', cwd: '../outside' },
        });
        assert.equal(pathErr.ok, false);
        assert.equal(pathErr.error.code, DEV_SERVER_ERROR_CODES.PATH_VIOLATION);

        const urlErr = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.configure, {
          action: 'upsert',
          server: { id: 'ssrf', command: 'node', readyUrl: 'http://169.254.169.254/latest' },
        });
        assert.equal(urlErr.ok, false);
        assert.equal(urlErr.error.code, DEV_SERVER_ERROR_CODES.INVALID_URL);

        // 3. devServers.configure upsert -> start -> logs -> stop -> delete
        const upserted = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.configure, {
          action: 'upsert',
          server: {
            id: 'api',
            name: 'RPC API',
            command: process.execPath,
            args: [scriptPath, String(port)],
            port,
            readyUrl: `http://127.0.0.1:${port}/health`,
            env: { TEST_TAG: 'rpc-tag' },
          },
        });
        assert.equal(upserted.ok, true);
        assert.equal(upserted.value.server.id, 'api');
        assert.equal('env' in upserted.value.server, false);

        const started = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.start, {
          id: 'api',
          timeoutMs: 8000,
          env: {
            RUNTIME_TOKEN: creds.sk,
            LEAK_LINE: `rpc_leak=${creds.ghp}`,
            BIDI_LEAK_LINE: `rpc_bidi=${creds.bidiSk}`,
          },
        });
        assert.equal(started.ok, true);
        assert.equal(started.value.ready, true);
        assert.equal(started.value.server.status, 'running');
        assert.equal(JSON.stringify(started).includes(creds.sk), false);

        const logsRes = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.logs, {
          id: 'api',
          tail: 50,
        });
        assert.equal(logsRes.ok, true);
        const joined = logsRes.value.lines.map((l) => l.text).join('\n');
        assert.equal(joined.includes(creds.ghp), false);
        assert.equal(joined.includes(creds.sk), false);
        assert.equal(joined.includes('[已脱敏:'), true);

        const stopped = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.stop, {
          id: 'api',
        });
        assert.equal(stopped.ok, true);
        assert.equal(stopped.value.stopped, true);
        assert.equal(stopped.value.server.status, 'stopped');
        assert.equal(await isPortOpen(port, { timeoutMs: 300 }), false);

        const deleted = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.configure, {
          action: 'delete',
          id: 'api',
        });
        assert.equal(deleted.ok, true);
        assert.equal(deleted.value.deletedId, 'api');

        // 4. 未知方法返回 tiangong/unknown-method，且脱敏方法名中的疑似凭据
        const unknown = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, `devServers.${creds.sk}`, {});
        assert.equal(unknown.ok, false);
        assert.equal(unknown.error.code, 'tiangong/unknown-method');
        assert.equal(JSON.stringify(unknown).includes(creds.sk), false);
        assert.match(unknown.error.message, /\[已脱敏:/);

        // 5. 非法载荷返回 VALIDATION
        const badPayload = await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.list, 'bad');
        assert.equal(badPayload.ok, false);
        assert.equal(badPayload.error.code, DEV_SERVER_ERROR_CODES.VALIDATION);
      } finally {
        disposeRpc();
        disposeRpc(); // 幂等
        assert.equal(hostCtx.routes.has('/api/tiangong-dsh/dev-servers'), false);
        await supervisor.dispose();
      }
    });
  });

  it('严格执行 Loopback 403 守卫、AbortSignal（预取消与运行中取消）、异常脱敏及防御性 env 剥离', async () => {
    await withTempDir('tg-ds-rpc-guard-', async (tmp) => {
      const ws = join(tmp, 'ws');
      mkdirSync(ws, { recursive: true });
      const creds = makeTestCredentials();

      // 写入一个永不监听目标端口的阻塞脚本以测试运行中 AbortSignal 取消
      const hangScript = join(ws, 'hang.mjs');
      writeFileSync(hangScript, 'setInterval(() => {}, 10000);\n', 'utf8');
      const unusedPort = await getFreePort();

      const supervisor = createDevServerSupervisor();
      const hostCtx = createMockHostContext();
      const disposeRpc = installDevServersRpc(hostCtx, {
        supervisor,
        defaultWorkspaceRoot: ws,
      });

      const route = hostCtx.routes.get('/api/tiangong-dsh/dev-servers');
      const clientConn = createClientConnectionForCtx(hostCtx);

      try {
        // 1. 非 loopback Origin -> 403
        const badOriginRes = await route.fetch(makeMockRequest({
          host: '127.0.0.1:9863',
          origin: 'https://attacker.example',
          body: makeRpcEnvelope('tiangong-dsh/dev-servers', DEV_SERVER_RPC_METHODS.list, {}),
        }));
        assert.equal(badOriginRes.status, 403);

        // 非 loopback Host -> 403
        const badHostRes = await route.fetch(makeMockRequest({
          host: 'attacker.example:9863',
          origin: null,
          body: makeRpcEnvelope('tiangong-dsh/dev-servers', DEV_SERVER_RPC_METHODS.list, {}),
        }));
        assert.equal(badHostRes.status, 403);

        // 非 JSON Content-Type -> 415
        const badCtRes = await route.fetch(makeMockRequest({
          host: '127.0.0.1:9863',
          origin: 'http://127.0.0.1:9863',
          contentType: 'text/plain',
          body: '{}',
        }));
        assert.equal(badCtRes.status, 415);

        // 2. 已取消 AbortSignal -> tiangong/cancelled
        const preAc = new AbortController();
        preAc.abort();
        const preCancelled = await callTiangongRpc(
          clientConn,
          RPC_CHANNELS.devServers,
          DEV_SERVER_RPC_METHODS.list,
          {},
          preAc.signal,
        );
        assert.equal(preCancelled.ok, false);
        assert.equal(preCancelled.error.code, DEV_SERVER_ERROR_CODES.CANCELLED);

        // 3. 运行中 AbortSignal 中断 devServers.start
        await callTiangongRpc(clientConn, RPC_CHANNELS.devServers, DEV_SERVER_RPC_METHODS.configure, {
          action: 'upsert',
          server: {
            id: 'slow',
            command: process.execPath,
            args: [hangScript],
            port: unusedPort,
          },
        });
        const inflightAc = new AbortController();
        setTimeout(() => inflightAc.abort(), 120);
        const inflightRes = await callTiangongRpc(
          clientConn,
          RPC_CHANNELS.devServers,
          DEV_SERVER_RPC_METHODS.start,
          { id: 'slow', timeoutMs: 8000 },
          inflightAc.signal,
        );
        assert.equal(inflightRes.ok, false);
        assert.equal(inflightRes.error.code, DEV_SERVER_ERROR_CODES.CANCELLED);
        // 子进程已被中止清理
        const slowLogs = await supervisor.logs(ws, 'slow');
        assert.equal(slowLogs.status, 'stopped');

        // 4. 缺失 supervisor 返回 service-unavailable，未知方法仍返回 unknown-method
        const missingHandler = createDevServersRpcHandler({});
        const unavailRes = await missingHandler(DEV_SERVER_RPC_METHODS.list, {});
        assert.equal(unavailRes.ok, false);
        assert.equal(unavailRes.error.code, 'tiangong/service-unavailable');
        const unknownWithoutSup = await missingHandler('devServers.bogus', {});
        assert.equal(unknownWithoutSup.ok, false);
        assert.equal(unknownWithoutSup.error.code, 'tiangong/unknown-method');

        // 5. 异常消息与 details 含凭据时脱敏并保留 err.code；返回 DTO 若误带 env 也会被剥离并脱敏
        const noisyHandler = createDevServersRpcHandler({
          defaultWorkspaceRoot: ws,
          supervisor: {
            async list() {
              return {
                workspaceRoot: ws,
                servers: [{ id: 's1', env: { SECRET: 'plain-should-strip' }, lastError: `failed ${creds.bidiSk}` }],
                detected: [{ id: 'd1', env: { SECRET: 'plain-should-strip' }, name: `App ${creds.sk}` }],
              };
            },
            async configure() {
              const err = new Error(`boom near ${creds.bidiSk}`);
              err.code = DEV_SERVER_ERROR_CODES.PATH_VIOLATION;
              err.details = { leaked: creds.ghp };
              throw err;
            },
          },
        });

        const cleanList = await noisyHandler(DEV_SERVER_RPC_METHODS.list, {});
        assert.equal(cleanList.ok, true);
        assert.equal('env' in cleanList.value.servers[0], false);
        assert.equal('env' in cleanList.value.detected[0], false);
        assert.equal(JSON.stringify(cleanList).includes(creds.sk), false);
        assert.equal(JSON.stringify(cleanList).includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
        assert.match(cleanList.value.servers[0].lastError, /\[已脱敏:/);
        assert.match(cleanList.value.detected[0].name, /\[已脱敏:/);

        const redactedErr = await noisyHandler(DEV_SERVER_RPC_METHODS.configure, { action: 'upsert', server: { id: 'x', command: 'node' } });
        assert.equal(redactedErr.ok, false);
        assert.equal(redactedErr.error.code, DEV_SERVER_ERROR_CODES.PATH_VIOLATION);
        assert.equal(JSON.stringify(redactedErr).includes(creds.sk), false);
        assert.equal(JSON.stringify(redactedErr).includes(creds.ghp), false);
        assert.match(redactedErr.error.message, /\[已脱敏:/);
        assert.match(redactedErr.error.details.leaked, /\[已脱敏:/);
      } finally {
        disposeRpc();
        await supervisor.dispose();
      }
    });
  });
});
