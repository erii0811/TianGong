import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { HOST_PLUGIN_NAME, PACKAGE_NAME, PLUGIN_ID, PLUGIN_VERSION, RPC_CHANNELS, RPC_PREFIX } from '../src/dsh/shared/constants.mjs';
import {
  buildRpcEndpoint,
  callTiangongRpc,
  isLoopbackAuthority,
  isLoopbackRequest,
  registerTiangongRpc,
} from '../src/dsh/rpc/carrier.mjs';
import {
  DSH_PROBE_SERVICES,
  UPSTREAM_MODULES_COUNT,
  createProbeHandler,
  installProbeRpc,
} from '../src/dsh/rpc/probe-rpc.mjs';
import {
  apply as applyHostPlugin,
  createTiangongHostPlugin,
  inject as hostInject,
  name as hostName,
} from '../src/dsh/host/index.mjs';
import { UPSTREAM_WHITELIST } from '../scripts/sync-upstream.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const UPSTREAM_DIR = resolve(REPO_ROOT, 'src', 'upstream');

const EXPECTED_UPSTREAM_EXPORTS = {
  'atomic-fs.mjs': ['atomicWriteFileSync', 'withFileLockSync', 'acquireFileLockSync', 'readFileSyncWithRetry', 'appendFileSyncWithRetry'],
  'checked-json.mjs': ['checkJsonSource', 'parseLosslessJson', 'requireCredentialFree', 'parseCheckedJson'],
  'error-fingerprint.mjs': ['extractErrorFocusText', 'normalizeErrorText', 'computeErrorFingerprint', 'classifyErrorCategory'],
  'evolution-contract.mjs': ['compareMemoryDeliveryPriority', 'computeMemoryReviewDueMs'],
  'managed-temp.mjs': ['sameTempObject', 'sameTempFile', 'tempOwner', 'withProbeDirectory'],
  'memory-delivery-format.mjs': ['estimateInjectionTokens', 'renderSessionStartIndex', 'selectSubSessionEntries', 'renderSubSessionIndex', 'renderReminderBlock'],
  'memory-file-guard.mjs': ['listMemoryFileIssues', 'clearMemoryFileIssue', 'backupMemoryEdit', 'noteMemoryFileIssue', 'requireVerifiedBackup'],
  'memory-files.mjs': ['serializeMemoryFile', 'parseMemoryFile', 'writeMemoryFile', 'readMemoryFile', 'renderMemoryIndex'],
  'path-glob.mjs': ['normalizeSlashes', 'matchSegmentWildcard', 'matchPathGlob', 'matchGlob'],
  'privacy-redact.mjs': ['findCredentials', 'redactCredentials', 'redactCredentialText', 'redactSensitiveText', 'redactCredentialsDeep'],
  'repo-memory-key.mjs': ['sharedMemoryTitle', 'sharedEntryHash', 'sharedEditVersion'],
  'text-file-encoding.mjs': ['encodeText', 'decodeUtf8Text', 'decodeTextFile', 'describeEncoding'],
  'tiangong-home.mjs': ['resolveTiangongHome', 'isManagedHomePath', 'readTiangongConfig', 'ensureTiangongHome'],
  'workspace-key.mjs': ['realpathWithNearestAncestor', 'resolveGitMainWorktreeRoot', 'normalizeWorkspaceRoot', 'workspaceHash'],
};

/**
 * 构造可自定义受限请求头（Host / Origin）的模拟 Fetch Request，
 * 避免标准 new Request() 自动丢弃浏览器受限请求头导致安全边界测试失真。
 */
function makeMockRequest({
  host = '127.0.0.1:9863',
  origin = null,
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

function makeRpcEnvelope(endpoint, method, payload, rpcId = 'rpc-test-1') {
  return JSON.stringify({
    type: 'client-request',
    rpcId,
    method: endpoint,
    payload: {
      method,
      payload,
    },
  });
}

function createMockHostContext({ withEffect = true, services = {} } = {}) {
  const routes = new Map();
  const effectDisposers = [];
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
          if (routes.get(route.path) === route) {
            routes.delete(route.path);
          }
        };
      },
    },
  };
  serviceMap.set('connection', connection);

  const ctx = {
    connection,
    routes,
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

  if (withEffect) {
    ctx.effect = (fn) => {
      const cleanup = fn();
      if (typeof cleanup === 'function') {
        effectDisposers.push(cleanup);
      }
      return () => {
        if (typeof cleanup === 'function') {
          const idx = effectDisposers.indexOf(cleanup);
          if (idx >= 0) effectDisposers.splice(idx, 1);
          cleanup();
        }
      };
    };
    ctx.dispose = () => {
      while (effectDisposers.length > 0) {
        const fn = effectDisposers.pop();
        fn();
      }
    };
  }

  return ctx;
}

describe('M0 Upstream Modules', () => {
  it('all 14 src/upstream/*.mjs modules dynamically import and expose expected functions', async () => {
    const actualFiles = readdirSync(UPSTREAM_DIR)
      .filter((entry) => entry.endsWith('.mjs'))
      .sort();
    const expectedFiles = Object.keys(EXPECTED_UPSTREAM_EXPORTS).sort();

    assert.equal(actualFiles.length, 14);
    assert.deepEqual(actualFiles, expectedFiles);

    const imported = {};
    for (const fileName of actualFiles) {
      const fileUrl = pathToFileURL(resolve(UPSTREAM_DIR, fileName)).href;
      const mod = await import(fileUrl);
      imported[fileName] = mod;

      for (const symbolName of EXPECTED_UPSTREAM_EXPORTS[fileName]) {
        assert.equal(
          typeof mod[symbolName],
          'function',
          `${fileName} should export function ${symbolName}`,
        );
      }
    }

    assert.equal(imported['path-glob.mjs'].matchGlob('src/**/*.mjs', 'src/dsh/host/index.mjs'), true);
    assert.equal(imported['path-glob.mjs'].matchGlob('src/**/*.mjs', 'test/m0-probe.test.mjs'), false);

    const serialized = imported['memory-files.mjs'].serializeMemoryFile({
      title: 'M0 探测规则',
      memoryType: 'lesson',
      body: '正文内容',
      why: '验证序列化与解析闭环',
      howToApply: '仅测试校验',
    });
    const parsed = imported['memory-files.mjs'].parseMemoryFile(serialized);
    assert.equal(parsed.title, 'M0 探测规则');
    assert.equal(parsed.memoryType, 'lesson');
    assert.equal(parsed.body, '正文内容');
    assert.equal(parsed.why, '验证序列化与解析闭环');
    assert.equal(parsed.howToApply, '仅测试校验');
  });
});

describe('M0 RPC Carrier Security Boundaries', () => {
  it('validates loopback authorities and request origins (including malformed bypass attempts)', () => {
    assert.equal(isLoopbackAuthority('127.0.0.1:9863'), true);
    assert.equal(isLoopbackAuthority('localhost:3080'), true);
    assert.equal(isLoopbackAuthority('LOCALHOST:3080'), true);
    assert.equal(isLoopbackAuthority('[::1]:3080'), true);
    assert.equal(isLoopbackAuthority('evil.example:3080'), false);
    assert.equal(isLoopbackAuthority('192.168.1.20:3080'), false);

    // Malformed Host authority bypass vectors (Major-5)
    for (const badHost of [
      '',
      '127.0.0.1:9863/',
      '@127.0.0.1:9863',
      ':@127.0.0.1:9863',
      '127.0.0.1:9863\r\n',
      '127.0.0.1:9863\t',
      '127.0.0.1:',
      '[::1]:',
      '127.0.0.1:9863?x=1',
      '127.0.0.1:9863#frag',
    ]) {
      assert.equal(isLoopbackAuthority(badHost), false, `should reject Host ${JSON.stringify(badHost)}`);
      assert.equal(
        isLoopbackRequest(makeMockRequest({ host: badHost, origin: null })),
        false,
        `isLoopbackRequest should reject Host ${JSON.stringify(badHost)}`,
      );
    }

    assert.equal(isLoopbackRequest(makeMockRequest({ host: '127.0.0.1:9863', origin: null })), true);
    assert.equal(isLoopbackRequest(makeMockRequest({ host: 'localhost:3080', origin: 'http://localhost:3080' })), true);
    assert.equal(isLoopbackRequest(makeMockRequest({ host: 'LOCALHOST:3080', origin: 'https://LOCALHOST:3080' })), true);
    assert.equal(isLoopbackRequest(makeMockRequest({ host: '[::1]:3080', origin: 'http://[::1]:3080' })), true);
    assert.equal(isLoopbackRequest(makeMockRequest({ host: '127.0.0.1:9863', origin: 'https://evil.example' })), false);
    assert.equal(isLoopbackRequest(makeMockRequest({ host: 'evil.example:9863', origin: null })), false);

    // Malformed Origin bypass vectors (Major-5)
    for (const badOrigin of [
      '',
      'null',
      'http://evil@127.0.0.1:9863',
      'http://127.0.0.1:9863/evil',
      'http://127.0.0.1:9863/',
      'http://127.0.0.1:9863?x=1',
      'http://127.0.0.1:9863?',
      'http://127.0.0.1:9863#frag',
      'http://127.0.0.1:9863\r\n',
      'http://127.0.0.1:',
      'ftp://127.0.0.1:9863',
    ]) {
      assert.equal(
        isLoopbackRequest(makeMockRequest({ host: '127.0.0.1:9863', origin: badOrigin })),
        false,
        `isLoopbackRequest should reject Origin ${JSON.stringify(badOrigin)}`,
      );
    }
  });

  it('allows valid loopback requests and enforces 403/405/415/400/bad-request/internal guards', async () => {
    const ctx = createMockHostContext();
    const channel = RPC_CHANNELS.probe;
    const endpoint = buildRpcEndpoint(channel);
    assert.equal(endpoint, `${RPC_PREFIX}/probe`);

    let mode = 'ok';
    const dispose = registerTiangongRpc(ctx, channel, async (method, payload) => {
      if (mode === 'throw-plain') {
        throw new Error('handler exploded');
      }
      if (mode === 'throw-coded') {
        const err = new Error('custom coded failure');
        err.code = 'tiangong/custom-error';
        throw err;
      }
      return {
        ok: true,
        value: { method, payload },
      };
    });

    const route = ctx.routes.get(`/api/${endpoint}`);
    assert.ok(route, 'route should be registered');
    assert.deepEqual(route.methods, ['POST']);

    for (const [host, origin] of [
      ['127.0.0.1:9863', 'http://127.0.0.1:9863'],
      ['localhost:3080', 'http://localhost:3080'],
      ['[::1]:3080', 'http://[::1]:3080'],
      ['127.0.0.1:9863', null],
    ]) {
      const res = await route.fetch(makeMockRequest({
        host,
        origin,
        contentType: 'application/json; charset=utf-8',
        body: makeRpcEnvelope(endpoint, 'probe.ping', { echo: 'ok' }, 'rpc-loopback'),
      }));
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.type, 'server-response');
      assert.equal(data.rpcId, 'rpc-loopback');
      assert.deepEqual(data.result, {
        ok: true,
        value: { method: 'probe.ping', payload: { echo: 'ok' } },
      });
    }

    // 恶意非 loopback Host 与畸形 Host/Origin -> 403
    for (const [badHost, badOrigin] of [
      ['evil.example:9863', null],
      ['127.0.0.1:9863/', null],
      ['@127.0.0.1:9863', null],
      ['127.0.0.1:9863\r\n', null],
      ['127.0.0.1:', null],
      ['127.0.0.1:9863', 'https://evil.example'],
      ['127.0.0.1:9863', ''],
      ['127.0.0.1:9863', 'null'],
      ['127.0.0.1:9863', 'http://evil@127.0.0.1:9863'],
      ['127.0.0.1:9863', 'http://127.0.0.1:9863/evil'],
      ['127.0.0.1:9863', 'http://127.0.0.1:9863/'],
      ['127.0.0.1:9863', 'http://127.0.0.1:9863?x=1'],
    ]) {
      const forbiddenRes = await route.fetch(makeMockRequest({
        host: badHost,
        origin: badOrigin,
        body: makeRpcEnvelope(endpoint, 'probe.status', {}),
      }));
      assert.equal(forbiddenRes.status, 403, `expected 403 for host=${badHost} origin=${String(badOrigin)}`);
    }

    // 非 POST 方法 -> 405
    const methodRes = await route.fetch(makeMockRequest({
      host: '127.0.0.1:9863',
      method: 'GET',
      body: makeRpcEnvelope(endpoint, 'probe.status', {}),
    }));
    assert.equal(methodRes.status, 405);

    // 非 application/json -> 415
    const badTypeRes = await route.fetch(makeMockRequest({
      host: '127.0.0.1:9863',
      contentType: 'text/plain',
      body: makeRpcEnvelope(endpoint, 'probe.status', {}),
    }));
    assert.equal(badTypeRes.status, 415);

    // 非法 JSON -> 400
    const badJsonRes = await route.fetch(makeMockRequest({
      host: '127.0.0.1:9863',
      body: '{invalid-json',
    }));
    assert.equal(badJsonRes.status, 400);

    // 非法信封 -> tiangong/bad-request
    const badEnvelopeRes = await route.fetch(makeMockRequest({
      host: '127.0.0.1:9863',
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'rpc-bad-env',
        method: endpoint,
        payload: { method: 'probe.status' }, // 缺少 payload 字段
      }),
    }));
    assert.equal(badEnvelopeRes.status, 200);
    const badEnvelopeData = await badEnvelopeRes.json();
    assert.equal(badEnvelopeData.rpcId, 'rpc-bad-env');
    assert.equal(badEnvelopeData.result.ok, false);
    assert.equal(badEnvelopeData.result.error.code, 'tiangong/bad-request');

    // handler 抛普通 Error -> tiangong/internal
    mode = 'throw-plain';
    const internalErrRes = await route.fetch(makeMockRequest({
      host: '127.0.0.1:9863',
      body: makeRpcEnvelope(endpoint, 'probe.status', {}, 'rpc-internal-err'),
    }));
    assert.equal(internalErrRes.status, 200);
    const internalErrData = await internalErrRes.json();
    assert.equal(internalErrData.rpcId, 'rpc-internal-err');
    assert.equal(internalErrData.result.ok, false);
    assert.equal(internalErrData.result.error.code, 'tiangong/internal');
    assert.equal(internalErrData.result.error.message, 'handler exploded');
    assert.ok(ctx.warnings.some((w) => w.includes('handler exploded')));

    // handler 抛带 code 的 Error -> 保留 code
    mode = 'throw-coded';
    const codedErrRes = await route.fetch(makeMockRequest({
      host: '127.0.0.1:9863',
      body: makeRpcEnvelope(endpoint, 'probe.status', {}, 'rpc-coded-err'),
    }));
    const codedErrData = await codedErrRes.json();
    assert.equal(codedErrData.result.ok, false);
    assert.equal(codedErrData.result.error.code, 'tiangong/custom-error');

    dispose();
    assert.equal(ctx.routes.size, 0);
  });

  it('callTiangongRpc delegates over /api, parses strict HTTP status, and passes AbortError through', async () => {
    await assert.rejects(
      () => callTiangongRpc(null, RPC_CHANNELS.probe, 'probe.status', {}),
      (err) => err.code === 'tiangong/no-connection',
    );

    const failingConnection = {
      rpc: {
        async call() {
          throw new Error('transport failure for /api/tiangong-dsh/probe: HTTP 403');
        },
      },
    };
    await assert.rejects(
      () => callTiangongRpc(failingConnection, RPC_CHANNELS.probe, 'probe.status', {}),
      (err) => err.code === 'tiangong/unreachable' && err.details?.httpStatus === 403,
    );

    // Minor-7: 宽松数值格式（0x193 / 403.0 / 尾部空格）不得被解析为 httpStatus
    for (const badStatusMsg of [
      'transport failure for /api/tiangong-dsh/probe: HTTP 0x193',
      'transport failure for /api/tiangong-dsh/probe: HTTP 403.0',
      'transport failure for /api/tiangong-dsh/probe: HTTP 403 ',
    ]) {
      const fuzzyConn = {
        rpc: {
          async call() {
            throw new Error(badStatusMsg);
          },
        },
      };
      await assert.rejects(
        () => callTiangongRpc(fuzzyConn, RPC_CHANNELS.probe, 'probe.status', {}),
        (err) => err.code === 'tiangong/unreachable' && err.details?.httpStatus === undefined,
      );
    }

    // Major-7: AbortError 必须原样透传而不被包装成 tiangong/unreachable
    const abortErr = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    const abortingConn = {
      rpc: {
        async call() {
          throw abortErr;
        },
      },
    };
    await assert.rejects(
      () => callTiangongRpc(abortingConn, RPC_CHANNELS.probe, 'probe.status', {}),
      (err) => err === abortErr,
    );

    const ac = new AbortController();
    ac.abort();
    const signalConn = {
      rpc: {
        async call() {
          throw new Error('aborted by signal');
        },
      },
    };
    await assert.rejects(
      () => callTiangongRpc(signalConn, RPC_CHANNELS.probe, 'probe.status', {}, ac.signal),
      (err) => err.message === 'aborted by signal' && err.code === undefined,
    );
  });
});

describe('M0 Probe RPC', () => {
  it('probe.status uses ctx.get when available without probing undeclared ctx properties', async () => {
    const ctx = createMockHostContext({
      services: {
        tools: {},
        storageDomain: {},
        sessions: {},
      },
    });

    // Minor-2: 验证当 ctx.get 为函数时即使服务返回 undefined，也不会再读取 ctx[key] 触发 Cordis inject 告警
    let accessedUndeclared = false;
    Object.defineProperty(ctx, 'agents', {
      configurable: true,
      get() {
        accessedUndeclared = true;
        return {};
      },
    });

    const handler = createProbeHandler(ctx);
    const res = await handler('probe.status', {});

    assert.equal(accessedUndeclared, false, 'must not read ctx[key] when ctx.get is a function');
    assert.equal(res.ok, true);
    assert.equal(res.value.packageName, PACKAGE_NAME);
    assert.equal(res.value.version, PLUGIN_VERSION);
    assert.equal(res.value.pluginId, PLUGIN_ID);
    assert.equal(res.value.nodeVersion, process.versions.node);
    assert.equal(res.value.upstreamModulesCount, UPSTREAM_MODULES_COUNT);
    assert.equal(res.value.upstreamModulesCount, 14);
    assert.equal(res.value.ready, true);
    assert.ok(Number.isFinite(Date.parse(res.value.timestamp)));

    assert.deepEqual(Object.keys(res.value.dshServices), [...DSH_PROBE_SERVICES]);
    assert.deepEqual(res.value.dshServices, {
      connection: true,
      tools: true,
      systemPrompt: false,
      sessionProjections: false,
      sessionProjectionCache: false,
      storageDomain: true,
      sessions: true,
      agents: false,
      sessionQuery: false,
      deepseekAccount: false,
    });
  });

  it('probe.status falls back to direct ctx[key] lookup when ctx.get is absent', async () => {
    const plainCtx = {
      connection: {},
      sessions: {},
    };
    const handler = createProbeHandler(plainCtx);
    const res = await handler('probe.status', {});

    assert.equal(res.ok, true);
    assert.deepEqual(res.value.dshServices, {
      connection: true,
      tools: false,
      systemPrompt: false,
      sessionProjections: false,
      sessionProjectionCache: false,
      storageDomain: false,
      sessions: true,
      agents: false,
      sessionQuery: false,
      deepseekAccount: false,
    });
  });

  it('probe.ping defaults empty echo to pong, strips Bidi/control chars, bounds length, and redacts credentials', async () => {
    const ctx = createMockHostContext();
    const handler = createProbeHandler(ctx);

    const defaultPing = await handler('probe.ping', {});
    assert.equal(defaultPing.ok, true);
    assert.equal(defaultPing.value.pong, true);
    assert.equal(defaultPing.value.echo, 'pong');
    assert.ok(Number.isFinite(Date.parse(defaultPing.value.timestamp)));

    const emptyPing = await handler('probe.ping', { echo: '   \u202E\u0007  ' });
    assert.equal(emptyPing.ok, true);
    assert.equal(emptyPing.value.echo, 'pong');

    // 运行期拼接测试令牌片段（含 Bidi 控制符注入绕过向量），确保触发真实脱敏且不以字面量密钥落盘
    const skSecret = ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');
    const bidiSkSecret = ['sk', '\u202Eproj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-');
    const ghpSecret = ['ghp', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('_');
    const echoInput = `probe sk=${skSecret} bidi=${bidiSkSecret} gh=${ghpSecret}`;

    const redactedPing = await handler('probe.ping', { echo: echoInput });
    assert.equal(redactedPing.ok, true);
    assert.equal(redactedPing.value.pong, true);
    assert.equal(redactedPing.value.echo.includes(skSecret), false);
    assert.equal(redactedPing.value.echo.includes(bidiSkSecret), false);
    assert.equal(redactedPing.value.echo.includes(ghpSecret), false);
    assert.equal(redactedPing.value.echo.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
    assert.match(redactedPing.value.echo, /\[已脱敏:/);

    // 超长 echo 截断至 <= 4096
    const hugePing = await handler('probe.ping', { echo: 'a'.repeat(10000) });
    assert.equal(hugePing.ok, true);
    assert.equal(hugePing.value.echo.length, 4096);
  });

  it('returns tiangong/cancelled when signal is aborted and tiangong/unknown-method for unsupported methods', async () => {
    const ctx = createMockHostContext();
    const handler = createProbeHandler(ctx);

    const ac = new AbortController();
    ac.abort();
    const cancelledRes = await handler('probe.status', {}, ac.signal);
    assert.equal(cancelledRes.ok, false);
    assert.equal(cancelledRes.error.code, 'tiangong/cancelled');

    const res = await handler('probe.unknown', {});
    assert.equal(res.ok, false);
    assert.equal(res.error.code, 'tiangong/unknown-method');
    assert.match(res.error.message, /probe\.unknown/);
  });

  it('installProbeRpc mounts /api/tiangong-dsh/probe and serves requests over carrier', async () => {
    const ctx = createMockHostContext();
    const dispose = installProbeRpc(ctx);
    const route = ctx.routes.get('/api/tiangong-dsh/probe');
    assert.ok(route);

    const clientConnection = {
      rpc: {
        async call(carrierPath, endpoint, callPayload, signal) {
          assert.equal(carrierPath, '/api');
          const targetRoute = ctx.routes.get(`/api/${endpoint}`);
          assert.ok(targetRoute, `missing route for /api/${endpoint}`);
          const response = await targetRoute.fetch(makeMockRequest({
            host: '127.0.0.1:9863',
            origin: 'http://127.0.0.1:9863',
            body: makeRpcEnvelope(endpoint, callPayload.method, callPayload.payload, 'rpc-e2e'),
            signal,
          }));
          const envelope = await response.json();
          return envelope.result;
        },
      },
    };

    const statusRes = await callTiangongRpc(clientConnection, RPC_CHANNELS.probe, 'probe.status', {});
    assert.equal(statusRes.ok, true);
    assert.equal(statusRes.value.ready, true);

    dispose();
    assert.equal(ctx.routes.size, 0);
  });
});

describe('M0 Host Plugin Entry', () => {
  it('exports Cordis plugin contract (name and minimal inject)', () => {
    assert.equal(hostName, HOST_PLUGIN_NAME);
    assert.deepEqual(hostInject, ['connection']);
    const plugin = createTiangongHostPlugin();
    assert.equal(plugin.name, HOST_PLUGIN_NAME);
    assert.deepEqual(plugin.inject, ['connection']);
    assert.equal(typeof plugin.apply, 'function');
  });

  it('apply(mockCtx) returns undefined when ctx.effect exists, supports effect rerun, and removes routes on dispose()', async () => {
    const effectRunners = [];
    const mockCtx = createMockHostContext({
      withEffect: true,
      services: { storageDomain: {} },
    });
    const baseEffect = mockCtx.effect;
    mockCtx.effect = (fn, label) => {
      effectRunners.push(fn);
      return baseEffect(fn, label);
    };

    const ret = applyHostPlugin(mockCtx, { memoryOnly: true });
    assert.equal(ret, undefined, 'apply with ctx.effect must return undefined');

    const route = mockCtx.routes.get('/api/tiangong-dsh/probe');
    assert.ok(route, 'host apply should register /api/tiangong-dsh/probe');

    const statusHttp = await route.fetch(makeMockRequest({
      host: '127.0.0.1:9863',
      body: makeRpcEnvelope('tiangong-dsh/probe', 'probe.status', {}, 'rpc-host-status'),
    }));
    assert.equal(statusHttp.status, 200);
    const statusJson = await statusHttp.json();
    assert.equal(statusJson.result.ok, true);
    assert.equal(statusJson.result.value.dshServices.connection, true);
    assert.equal(statusJson.result.value.dshServices.storageDomain, true);

    mockCtx.dispose();
    assert.equal(mockCtx.routes.size, 0, 'dispose() must unregister all routes with zero residue');

    // Minor-1: 模拟 ctx.effect 重跑时，局部 disposed 不污染新一次挂载的清理句柄
    const rerunCleanup = effectRunners[0]();
    assert.equal(mockCtx.routes.size, 1, 'rerun must re-register /api/tiangong-dsh/probe');
    rerunCleanup();
    assert.equal(mockCtx.routes.size, 0, 'rerun cleanup must unregister new route');

    // 幂等二次 dispose 不应抛错
    mockCtx.dispose();
    assert.equal(mockCtx.routes.size, 0);
  });

  it('importing scripts/sync-upstream.mjs does not trigger sync side effects', () => {
    assert.equal(Array.isArray(UPSTREAM_WHITELIST), true);
    assert.equal(UPSTREAM_WHITELIST.length, 14);
  });

  it('supports fallback synchronous cleanup when ctx.effect is absent and custom internals injection', async () => {
    const mockCtx = createMockHostContext({ withEffect: false });
    const dispose = applyHostPlugin(mockCtx, { memoryOnly: true });

    assert.equal(typeof dispose, 'function');
    assert.ok(mockCtx.routes.has('/api/tiangong-dsh/probe'));

    const route = mockCtx.routes.get('/api/tiangong-dsh/probe');
    const pingHttp = await route.fetch(makeMockRequest({
      host: 'localhost:3080',
      body: makeRpcEnvelope('tiangong-dsh/probe', 'probe.ping', { echo: 'hello' }, 'rpc-host-ping'),
    }));
    assert.equal(pingHttp.status, 200);
    const pingJson = await pingHttp.json();
    assert.equal(pingJson.result.ok, true);
    assert.equal(pingJson.result.value.echo, 'hello');

    dispose();
    assert.equal(mockCtx.routes.size, 0);

    let customDisposed = false;
    const customPlugin = createTiangongHostPlugin({
      installProbeRpc(ctx, cfg) {
        assert.equal(ctx, mockCtx);
        assert.equal(cfg.loopbackOnly, true);
        return () => {
          customDisposed = true;
        };
      },
    });
    const disposeCustom = customPlugin.apply(mockCtx, { loopbackOnly: true, memoryOnly: true });
    assert.equal(customDisposed, false);
    disposeCustom();
    assert.equal(customDisposed, true);
  });
});
