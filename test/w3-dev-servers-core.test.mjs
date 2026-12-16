/**
 * 天工 DSH W3-S1 P4 开发服务器核心引擎单测套件
 * - 静态红线：校验 config.mjs / detector.mjs 绝不向 .tiangong/launch.json 或 ~/.tiangong 写盘，且源码无明文凭据
 * - 动态隔离：.tiangong-dsh/launch.json 与只读 .tiangong/launch.json 合并优先级、只读不可删、写操作零触碰遗留文件、凭据（含 Bidi）拒止与 cwd 路径防逃逸
 * - 探测、日志与端口/SSRF 守卫：只读项目探测、流式分片与 Bidi 脱敏日志环、ANSI 本地 URL 提取、非 loopback URL 拒止
 * - 真实子进程生命周期：以 process.execPath 启动真实 loopback HTTP 服务，验证临时 env 不落盘、就绪探针、日志脱敏、dependsOn 拓扑启动与环检测、stop 与 dispose() 进程树零残留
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
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEV_SERVER_CONFIG_REL_PATH,
  LEGACY_DEV_SERVER_CONFIG_REL_PATH,
} from '../src/dsh/shared/constants.mjs';
import { isPidAlive } from '../src/upstream/atomic-fs.mjs';
import { findCredentials, STRUCTURAL_CREDENTIAL_RULE_IDS } from '../src/upstream/privacy-redact.mjs';
import {
  DEV_SERVER_ERROR_CODES,
  deleteServerConfig,
  loadWorkspaceServers,
  normalizeServerSpec,
  resolveDevServerConfigPaths,
  upsertServerConfig,
} from '../src/dsh/dev-servers/config.mjs';
import { detectWorkspaceServers } from '../src/dsh/dev-servers/detector.mjs';
import { createLogBuffer, extractLocalUrl } from '../src/dsh/dev-servers/log-buffer.mjs';
import {
  assertLoopbackReadyUrl,
  isPortOpen,
  probeHttpReady,
  waitForServerReady,
} from '../src/dsh/dev-servers/ports.mjs';
import { createDevServerSupervisor } from '../src/dsh/dev-servers/supervisor.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

function makeTestCredentials() {
  return {
    sk: ['sk', 'proj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-'),
    bidiSk: ['sk', '\u202Eproj', '9a8b7c6d5e4f3g2h1j0k1l2m3n'].join('-'),
    ghp: ['ghp', '9a8b7c6d5e4f3g2h1j0k1l2m'].join('_'),
    bidiGhp: ['ghp', '\u202E9a8b7c6d5e4f3g2h1j0k1l2m'].join('_'),
    pass: ['My', 'S3cr3t', 'Pass!99'].join(''),
    bidiPass: ['My', '\u202ES3cr3t', 'Pass!99'].join(''),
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
      // Windows 下短延时再清理一次
      await new Promise((r) => setTimeout(r, 80));
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure in temp
      }
    }
  }
}

function createDirLink(targetDir, linkPath) {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  symlinkSync(targetDir, linkPath, linkType);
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

function stripJsComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

describe('W3-S1 静态红线校验', () => {
  it('config.mjs 与 detector.mjs 绝无向 .tiangong/launch.json 或 ~/.tiangong 写入的路径', () => {
    const configCode = stripJsComments(readFileSync(join(REPO_ROOT, 'src/dsh/dev-servers/config.mjs'), 'utf8'));
    const detectorRaw = readFileSync(join(REPO_ROOT, 'src/dsh/dev-servers/detector.mjs'), 'utf8');
    const detectorCode = stripJsComments(detectorRaw);

    // detector.mjs 纯只读：不导入任何写盘/锁/删除原语，不提及 .tiangong
    assert.equal(/\b(writeFileSync|writeFile|mkdirSync|mkdir|unlinkSync|unlink|renameSync|rename|rmSync|atomicWriteFileSync|withFileLockSync)\b/.test(detectorCode), false);
    assert.equal(detectorRaw.includes('.tiangong'), false);

    // config.mjs 中写入和锁仅作用于 paths.configPath / paths.lockPath（.tiangong-dsh）
    assert.equal(configCode.includes('LEGACY_DEV_SERVER_CONFIG_REL_PATH'), true);
    assert.equal(configCode.includes('DEV_SERVER_CONFIG_REL_PATH'), true);
    assert.equal(/\b(ensureTiangongHome|updateTiangongConfig|getTiangongConfigPath)\b/.test(configCode), false);
    const writeCalls = [...configCode.matchAll(/\b(atomicWriteFileSync|withFileLockSync|writeFileSync|mkdirSync|unlinkSync|renameSync)\s*\(([^)]*)/g)];
    assert.ok(writeCalls.length >= 2, 'config.mjs should use withFileLockSync and atomicWriteFileSync');
    for (const match of writeCalls) {
      assert.equal(match[2].includes('legacy'), false, `forbidden legacy write/lock call: ${match[0]}`);
      assert.equal(match[2].includes('.tiangong/'), false, `forbidden .tiangong/ write/lock call: ${match[0]}`);
    }
  });

  it('全部 W3-S1 核心源码不含任何明文凭据', () => {
    const files = [
      'src/dsh/dev-servers/config.mjs',
      'src/dsh/dev-servers/detector.mjs',
      'src/dsh/dev-servers/log-buffer.mjs',
      'src/dsh/dev-servers/ports.mjs',
      'src/dsh/dev-servers/supervisor.mjs',
    ];
    for (const relPath of files) {
      const text = readFileSync(join(REPO_ROOT, relPath), 'utf8');
      const hits = findCredentials(text, { only: STRUCTURAL_CREDENTIAL_RULE_IDS });
      assert.deepEqual(hits, [], `${relPath} must not contain plaintext credentials`);
    }
  });
});

describe('config.mjs — 严格写隔离、只读回退合并、凭据拒止与路径安全', () => {
  it('合并 .tiangong-dsh 与只读 .tiangong/launch.json；支持多种格式并保护原文件丝毫未变', async () => {
    await withTempDir('tg-ds-cfg-', async (tmp) => {
      const ws = join(tmp, 'workspace');
      mkdirSync(join(ws, 'apps/web'), { recursive: true });
      mkdirSync(join(ws, 'services/api'), { recursive: true });

      const paths = resolveDevServerConfigPaths(ws);
      assert.equal(paths.configPath.endsWith(join('.tiangong-dsh', 'launch.json')), true);
      assert.equal(paths.legacyConfigPath.endsWith(join('.tiangong', 'launch.json')), true);

      // 放置 legacy .tiangong/launch.json（使用 configurations + runtimeExecutable/runtimeArgs/url/${workspaceFolder}）
      mkdirSync(join(ws, '.tiangong'), { recursive: true });
      const legacyPayload = JSON.stringify({
        configurations: [
          {
            name: 'Legacy Web',
            runtimeExecutable: 'npm',
            runtimeArgs: ['run', 'dev'],
            cwd: '${workspaceFolder}/apps/web',
            port: 5173,
            url: 'http://127.0.0.1:5173/',
            env: { NODE_ENV: 'development' },
          },
          {
            id: 'legacy-api',
            name: 'Legacy API',
            command: 'node',
            args: ['server.js'],
            cwd: 'services/api',
            port: 4000,
          },
        ],
      }, null, 2);
      writeFileSync(paths.legacyConfigPath, legacyPayload, 'utf8');
      if (process.platform !== 'win32') {
        chmodSync(paths.legacyConfigPath, 0o444);
      }
      const beforeLegacyStat = statSync(paths.legacyConfigPath);
      const beforeLegacyBytes = readFileSync(paths.legacyConfigPath, 'utf8');

      // 首次只读加载：不创建 .tiangong-dsh 目录，仅合并读取
      const initial = loadWorkspaceServers(ws);
      assert.equal(existsSync(paths.configPath), false);
      assert.equal(initial.servers.length, 2);
      assert.equal(initial.servers[0].id, 'legacy-web');
      assert.equal(initial.servers[0].cwd, 'apps/web');
      assert.equal(initial.servers[0].source, 'legacy-tiangong');
      assert.equal(initial.servers[0].readOnlySource, true);
      assert.deepEqual(initial.servers[0].envKeys, ['NODE_ENV']);
      assert.equal('env' in initial.servers[0], false);

      // 尝试删除 legacy-tiangong 条目必须被拒绝且不改原文件
      assert.throws(
        () => deleteServerConfig(ws, 'legacy-api'),
        (err) => err?.code === DEV_SERVER_ERROR_CODES.READ_ONLY_SOURCE,
      );

      // 在 .tiangong-dsh/launch.json 覆写 legacy-api 并新增 worker
      const overridden = upsertServerConfig(ws, {
        id: 'legacy-api',
        name: 'DSH Overridden API',
        command: process.execPath,
        args: ['server.mjs'],
        cwd: 'services/api',
        port: 4001,
        env: { PORT: '4001', LOG_LEVEL: 'info' },
      });
      assert.equal(overridden.server.source, 'dsh');
      assert.equal(overridden.server.readOnlySource, false);
      assert.deepEqual(overridden.server.envKeys, ['PORT', 'LOG_LEVEL']);
      assert.equal('env' in overridden.server, false);

      // 核对 .tiangong-dsh/launch.json 格式稳定为 { version: 1, servers: [...] }
      const savedDoc = JSON.parse(readFileSync(paths.configPath, 'utf8'));
      assert.equal(savedDoc.version, 1);
      assert.equal(Array.isArray(savedDoc.servers), true);
      assert.equal(savedDoc.servers.length, 1);
      assert.equal(savedDoc.servers[0].id, 'legacy-api');

      // 合并后 legacy-api 来自 dsh，legacy-web 仍为只读 legacy-tiangong
      const merged = loadWorkspaceServers(ws);
      const apiItem = merged.servers.find((s) => s.id === 'legacy-api');
      const webItem = merged.servers.find((s) => s.id === 'legacy-web');
      assert.equal(apiItem.source, 'dsh');
      assert.equal(apiItem.readOnlySource, false);
      assert.equal(apiItem.port, 4001);
      assert.equal(webItem.source, 'legacy-tiangong');
      assert.equal(webItem.readOnlySource, true);

      // 删除 DSH 覆写条目：仅从 .tiangong-dsh/launch.json 移除，恢复回退 legacy-tiangong
      const deleted = deleteServerConfig(ws, 'legacy-api');
      assert.equal(deleted.deletedId, 'legacy-api');
      const afterDeleteApi = deleted.servers.find((s) => s.id === 'legacy-api');
      assert.equal(afterDeleteApi.source, 'legacy-tiangong');
      assert.equal(afterDeleteApi.readOnlySource, true);

      // 铁证：.tiangong/launch.json 内容与 mtime 丝毫未变
      const afterLegacyStat = statSync(paths.legacyConfigPath);
      const afterLegacyBytes = readFileSync(paths.legacyConfigPath, 'utf8');
      assert.equal(afterLegacyBytes, beforeLegacyBytes);
      assert.equal(afterLegacyStat.mtimeMs, beforeLegacyStat.mtimeMs);
      if (process.platform !== 'win32') {
        chmodSync(paths.legacyConfigPath, 0o644);
      }
    });
  });

  it('兼容顶层数组格式 .tiangong/launch.json 且拒绝符号链接逃逸的配置文件', async () => {
    await withTempDir('tg-ds-arr-', async (tmp) => {
      const ws = join(tmp, 'ws');
      const outside = join(tmp, 'outside');
      mkdirSync(ws, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const paths = resolveDevServerConfigPaths(ws);
      mkdirSync(paths.legacyConfigDir, { recursive: true });
      writeFileSync(
        paths.legacyConfigPath,
        JSON.stringify([{ id: 'arr-srv', command: 'node', args: ['index.js'] }]),
        'utf8',
      );
      const loaded = loadWorkspaceServers(ws);
      assert.equal(loaded.servers.length, 1);
      assert.equal(loaded.servers[0].id, 'arr-srv');
      assert.equal(loaded.servers[0].readOnlySource, true);

      // 若 .tiangong 目录本身是指向外部目录的符号链接/联接，必须拒绝读取其中条目
      const ws2 = join(tmp, 'ws2');
      mkdirSync(ws2, { recursive: true });
      writeFileSync(join(outside, 'launch.json'), JSON.stringify({ servers: [{ id: 'evil', command: 'node' }] }), 'utf8');
      createDirLink(outside, join(ws2, '.tiangong'));
      const escapedLoad = loadWorkspaceServers(ws2);
      assert.equal(escapedLoad.servers.length, 0);
      assert.ok(escapedLoad.warnings.length > 0);
    });
  });

  it('写入前拦截全部字段（含 Bidi 粘连）中的疑似凭据，且绝不在报错或 DTO 中回显明文', async () => {
    await withTempDir('tg-ds-sec-', async (tmp) => {
      const ws = join(tmp, 'ws');
      mkdirSync(ws, { recursive: true });
      const creds = makeTestCredentials();

      const badCases = [
        { label: 'name', spec: { id: 's1', name: `App ${creds.sk}`, command: 'node' }, secret: creds.sk },
        { label: 'name-bidi', spec: { id: 's2', name: `App ${creds.bidiSk}`, command: 'node' }, secret: creds.bidiSk },
        { label: 'command', spec: { id: 's3', command: `TOKEN=${creds.ghp}` }, secret: creds.ghp },
        { label: 'args-single', spec: { id: 's4', command: 'node', args: [creds.bidiGhp] }, secret: creds.bidiGhp },
        { label: 'args-pair', spec: { id: 's5', command: 'node', args: ['--password', creds.pass] }, secret: creds.pass },
        { label: 'cwd', spec: { id: 's6', command: 'node', cwd: creds.sk }, secret: creds.sk },
        { label: 'readyUrl', spec: { id: 's7', command: 'node', readyUrl: `http://admin:${creds.pass}@127.0.0.1:3000/` }, secret: creds.pass },
        { label: 'env-val', spec: { id: 's8', command: 'node', env: { API_TOKEN: creds.sk } }, secret: creds.sk },
        { label: 'env-keyval-bidi', spec: { id: 's9', command: 'node', env: { DB_PASSWORD: creds.bidiPass } }, secret: creds.bidiPass },
      ];

      for (const tc of badCases) {
        assert.throws(
          () => upsertServerConfig(ws, tc.spec),
          (err) => {
            assert.equal(err?.code, DEV_SERVER_ERROR_CODES.SECRET_DETECTED, `case ${tc.label} got ${err?.code}`);
            assert.equal(String(err.message).includes(tc.secret), false, `case ${tc.label} leaked secret in message`);
            assert.equal(JSON.stringify(err.details || {}).includes(tc.secret), false, `case ${tc.label} leaked secret in details`);
            return true;
          },
        );
      }

      // 占位符引用仍正常放行
      const okRes = upsertServerConfig(ws, {
        id: 'safe-env',
        command: 'node',
        args: ['app.js'],
        env: { API_KEY: '${MY_API_KEY}', NODE_ENV: 'development' },
      });
      assert.deepEqual(okRes.server.envKeys, ['API_KEY', 'NODE_ENV']);
      assert.equal('env' in okRes.server, false);
    });
  });

  it('严格拦截 cwd 越界、符号链接逃逸、unsafeMemoryPath 与非 loopback readyUrl', async () => {
    await withTempDir('tg-ds-path-', async (tmp) => {
      const ws = join(tmp, 'ws');
      const outside = join(tmp, 'outside');
      mkdirSync(join(ws, 'packages/app'), { recursive: true });
      mkdirSync(outside, { recursive: true });
      createDirLink(outside, join(ws, 'escape-link'));
      writeFileSync(join(ws, 'not-a-dir.txt'), 'hi', 'utf8');

      const badCwds = [
        '../outside',
        'packages/../../outside',
        outside,
        'escape-link',
        'escape-link/nested',
        'not-a-dir.txt',
        'packages/\u0000app',
        'packages/\u202Eapp',
        '[已脱敏:密钥]/app',
      ];

      for (const badCwd of badCwds) {
        assert.throws(
          () => normalizeServerSpec({ id: 'bad', command: 'node', cwd: badCwd }, { workspaceRoot: ws, strict: true }),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.PATH_VIOLATION,
          `expected PATH_VIOLATION for cwd=${JSON.stringify(badCwd)}`,
        );
      }

      // 非 loopback readyUrl 同样在配置归一化期拒止
      for (const badUrl of ['https://example.com/health', 'http://169.254.169.254/latest', 'http://0.0.0.0:3000/', 'file:///etc/passwd']) {
        assert.throws(
          () => normalizeServerSpec({ id: 'ssrf', command: 'node', readyUrl: badUrl }, { workspaceRoot: ws, strict: true }),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.INVALID_URL,
        );
      }

      const good = normalizeServerSpec({ id: 'ok', command: 'node', cwd: join(ws, 'packages/app') }, { workspaceRoot: ws, strict: true });
      assert.equal(good.cwd, 'packages/app');

      // [m-3] 字符串 args 拆分后校验 MAX_ARG_CHARS (2048)
      assert.throws(
        () => normalizeServerSpec({ id: 'long-arg', command: 'node', args: `ok ${'a'.repeat(2049)}` }, { workspaceRoot: ws, strict: true }),
        (err) => err?.code === DEV_SERVER_ERROR_CODES.VALIDATION,
      );
    });
  });

  it('[M-4] & [m-3] upsertServerConfig 省略 env 时保留既有校验 env（含 legacy 覆写），显式 env: {} 清空；deleteServerConfig 不建空 .tiangong-dsh 目录', async () => {
    await withTempDir('tg-ds-m4m3-', async (tmp) => {
      const ws = join(tmp, 'ws');
      mkdirSync(join(ws, '.tiangong'), { recursive: true });
      const paths = resolveDevServerConfigPaths(ws);
      writeFileSync(paths.legacyConfigPath, JSON.stringify({
        servers: [
          {
            id: 'web',
            name: 'Legacy Web',
            command: 'node',
            args: ['app.js'],
            env: { NODE_ENV: 'development', API_BASE: 'http://127.0.0.1:4000' },
          },
        ],
      }), 'utf8');

      // [m-3] .tiangong-dsh/launch.json 不存在时删除遗留条目或不存在条目，绝不创建空 .tiangong-dsh/ 或锁文件
      assert.throws(
        () => deleteServerConfig(ws, 'web'),
        (err) => err?.code === DEV_SERVER_ERROR_CODES.READ_ONLY_SOURCE,
      );
      assert.equal(existsSync(paths.configDir), false);

      assert.throws(
        () => deleteServerConfig(ws, 'missing-srv'),
        (err) => err?.code === DEV_SERVER_ERROR_CODES.NOT_FOUND,
      );
      assert.equal(existsSync(paths.configDir), false);

      // [M-4] 编辑保存未传 env（undefined）时保留 legacy 已校验 env
      const firstOverride = upsertServerConfig(ws, {
        id: 'web',
        name: 'Edited Web',
        command: 'node',
        args: ['app.js', '--watch'],
        cwd: '.',
      });
      assert.deepEqual(firstOverride.server.envKeys, ['NODE_ENV', 'API_BASE']);

      // 再次编辑（更新 .tiangong-dsh 已有条目且未传 env）仍保留 env
      const secondEdit = upsertServerConfig(ws, {
        id: 'web',
        name: 'Edited Web 2',
        command: 'node',
        args: ['app.js'],
        cwd: '.',
      });
      assert.deepEqual(secondEdit.server.envKeys, ['NODE_ENV', 'API_BASE']);

      // 显式传入 env: {} 才清空
      const cleared = upsertServerConfig(ws, {
        id: 'web',
        name: 'Cleared Web',
        command: 'node',
        args: ['app.js'],
        cwd: '.',
        env: {},
      });
      assert.deepEqual(cleared.server.envKeys, []);
    });
  });
});

describe('detector.mjs — 纯只读工作区探测', () => {
  it('自动识别 pnpm/yarn/npm 与 Vite/Next/Astro/Nuxt/Node 端口提示，且零写盘', async () => {
    await withTempDir('tg-ds-det-', async (tmp) => {
      const viteWs = join(tmp, 'vite-pnpm');
      mkdirSync(viteWs, { recursive: true });
      writeFileSync(join(viteWs, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf8');
      writeFileSync(join(viteWs, 'package.json'), JSON.stringify({
        name: 'my-vite-app',
        scripts: {
          dev: 'vite',
          preview: 'vite preview',
          start: 'PORT=4567 node server.js',
        },
      }), 'utf8');

      const viteRes = detectWorkspaceServers(viteWs);
      assert.equal(existsSync(join(viteWs, '.tiangong-dsh')), false);
      assert.equal(existsSync(join(viteWs, '.tiangong')), false);
      assert.equal(viteRes.length, 3);
      assert.equal(viteRes[0].command, 'pnpm');
      assert.deepEqual(viteRes[0].args, ['run', 'dev']);
      assert.equal(viteRes[0].port, 5173);
      assert.equal(viteRes[1].id, 'start');
      assert.equal(viteRes[1].port, 4567);
      assert.equal(viteRes[2].id, 'preview');
      assert.equal(viteRes[2].port, 4173);

      const nextWs = join(tmp, 'next-yarn');
      mkdirSync(nextWs, { recursive: true });
      writeFileSync(join(nextWs, 'yarn.lock'), '# yarn\n', 'utf8');
      writeFileSync(join(nextWs, 'package.json'), JSON.stringify({
        name: 'my-next',
        scripts: { dev: 'next dev', serve: 'astro dev' },
      }), 'utf8');
      const nextRes = detectWorkspaceServers(nextWs);
      assert.equal(nextRes[0].command, 'yarn');
      assert.equal(nextRes[0].port, 3000);
      assert.equal(nextRes[1].port, 4321);

      const pyWs = join(tmp, 'py-app');
      mkdirSync(pyWs, { recursive: true });
      writeFileSync(join(pyWs, 'manage.py'), 'print("django")\n', 'utf8');
      writeFileSync(join(pyWs, 'pyproject.toml'), '[project]\ndependencies = ["fastapi", "uvicorn"]\n', 'utf8');
      const pyRes = detectWorkspaceServers(pyWs);
      assert.equal(pyRes.some((c) => c.framework === 'django' && c.port === 8000), true);
      assert.equal(pyRes.some((c) => c.framework === 'fastapi' && c.port === 8000), true);
    });
  });
});

describe('log-buffer.mjs 与 ports.mjs — Bidi 日志脱敏、环形淘汰、URL 提取与 SSRF 防护', () => {
  it('流式跨 chunk 拼接与 Bidi 切点脱敏、有界淘汰及检索过滤', () => {
    const creds = makeTestCredentials();
    const buf = createLogBuffer({ maxLines: 4, maxBytes: 180 });

    // 跨 chunk 拆分凭据后必须整体脱敏，不残留半截明文
    buf.push('stdout', 'API_TOKEN=sk-proj-');
    buf.push('stdout', '9a8b7c6d5e4f3g2h1j0k1l2m3n\n');

    // Bidi 粘连凭据（不先 strip）仍必须脱敏
    buf.push('stderr', `fatal: token=${creds.bidiGhp}\n`);

    // [C-2] ANSI 颜色包裹与 ANSI 切分凭据必须完整脱敏，绝不因 \x1b[...m 末尾字母 m 逃逸
    buf.push('stdout', `\u001b[31m${creds.sk}\u001b[0m\n`);
    buf.push('stdout', `\u001b[36m${creds.ghp}\u001b[0m\n`);
    buf.push('stdout', `token=${creds.sk.slice(0, 3)}\u001b[0m${creds.sk.slice(3)}\n`);
    buf.push('stdout', `prefix\u001b[31m${creds.sk}\u001b[0msuffix\n`);

    // 无结尾换行也应能被立即检索且脱敏
    buf.push('stdout', `ready http://127.0.0.1:5173/ key=${creds.sk}`);

    const all = buf.query({ tail: 10 });
    assert.equal(all.totalLines, 4);
    assert.equal(all.lines.length, 4);
    for (const line of all.lines) {
      assert.equal(line.text.includes(creds.sk), false);
      assert.equal(line.text.includes(creds.ghp), false);
      assert.equal(line.text.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
      assert.equal(line.text.includes('9a8b7c6d5e4f3g2h1j0k1l2m'), false);
      assert.equal(line.text.includes('[已脱敏:'), true);
    }

    const filtered = buf.query({ tail: 10, query: 'ready' });
    assert.equal(filtered.lines.length, 1);
    assert.equal(filtered.lines[0].stream, 'stdout');

    // maxLines 环形淘汰
    buf.push('stdout', '\nline-4\nline-5\nline-6\n');
    const bounded = buf.query({ tail: 10 });
    assert.ok(bounded.totalLines <= 4);
    assert.ok(bounded.totalBytes <= 180);

    buf.clear();
    assert.equal(buf.query().totalLines, 0);
  });

  it('extractLocalUrl 剥离 ANSI 控制码、归一 0.0.0.0 并拒绝外网、带凭据与 Bidi/ANSI 粘连凭据 URL', () => {
    const creds = makeTestCredentials();
    assert.equal(
      extractLocalUrl('\u001b[32m  ➜  Local:   \u001b[36mhttp://localhost:\u001b[1m5173\u001b[22m/\u001b[0m'),
      'http://localhost:5173/',
    );
    assert.equal(extractLocalUrl('Listening on http://0.0.0.0:8080/api.'), 'http://127.0.0.1:8080/api');
    assert.equal(extractLocalUrl('Network: http://192.168.1.42:5173/'), null);
    assert.equal(extractLocalUrl('External: https://example.com:3000/'), null);
    assert.equal(extractLocalUrl(`http://admin:${creds.pass}@127.0.0.1:3000/`), null);
    assert.equal(extractLocalUrl(`http://127.0.0.1:3000/cb?token=${creds.sk}`), null);
    // [C-2] Bidi / ANSI 粘连凭据不可绕过 extractLocalUrl
    assert.equal(extractLocalUrl(`http://127.0.0.1:3000/abc\u202E${creds.sk}`), null);
    assert.equal(extractLocalUrl(`http://127.0.0.1:3000/abc\u001b[31m${creds.sk}\u001b[0m`), null);
  });

  it('ports.mjs 限制仅探测 loopback 主机，拒绝尾点/八进制/DNS 污染 SSRF、无限流挂起，并支持真实 HTTP 探针与 Abort', async () => {
    const creds = makeTestCredentials();
    for (const badUrl of [
      'http://169.254.169.254/latest/meta-data/',
      'https://example.com/health',
      'http://10.0.0.5:8080/',
      'http://0.0.0.0:3000/',
      'http://localhost.:3000/health',
      'http://127.0.0.1.:3000/health',
      'http://0177.0.0.1:3000/health',
      'ftp://127.0.0.1:21/',
      `http://user:${creds.pass}@127.0.0.1:3000/`,
    ]) {
      assert.throws(() => assertLoopbackReadyUrl(badUrl), (err) => err?.code === DEV_SERVER_ERROR_CODES.INVALID_URL);
      await assert.rejects(() => probeHttpReady(badUrl), (err) => err?.code === DEV_SERVER_ERROR_CODES.INVALID_URL);
    }

    await assert.rejects(() => isPortOpen(80, { host: '169.254.169.254' }), (err) => err?.code === DEV_SERVER_ERROR_CODES.INVALID_URL);
    await assert.rejects(() => isPortOpen(80, { host: 'localhost.' }), (err) => err?.code === DEV_SERVER_ERROR_CODES.INVALID_URL);
    await assert.rejects(() => isPortOpen(80, { host: '0177.0.0.1' }), (err) => err?.code === DEV_SERVER_ERROR_CODES.INVALID_URL);

    // [M-3] 自定义 lookup 模拟 /etc/hosts 污染与 autoSelectFamily all: true 混合非 loopback 地址均被拒止
    const poisonedSingleLookup = (_host, _opts, cb) => cb(null, '169.254.169.254', 4);
    const poisonedAllLookup = (_host, opts, cb) => {
      if (opts?.all) {
        cb(null, [{ address: '127.0.0.1', family: 4 }, { address: '10.0.0.8', family: 4 }]);
      } else {
        cb(null, '10.0.0.8', 4);
      }
    };
    await assert.rejects(
      () => probeHttpReady('http://localhost:8080/health', { lookup: poisonedSingleLookup }),
      (err) => err?.code === DEV_SERVER_ERROR_CODES.INVALID_URL,
    );
    await assert.rejects(
      () => probeHttpReady('http://localhost:8080/health', { lookup: poisonedAllLookup }),
      (err) => err?.code === DEV_SERVER_ERROR_CODES.INVALID_URL,
    );
    await assert.rejects(
      () => isPortOpen(8080, { host: 'localhost', lookup: poisonedAllLookup }),
      (err) => err?.code === DEV_SERVER_ERROR_CODES.INVALID_URL,
    );

    // 真实 loopback HTTP 服务器探针 + 无限响应流（SSE）读到状态码即结束不挂起
    const srv = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      } else if (req.url === '/infinite-stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write('data: keepalive\n\n');
      } else {
        res.writeHead(503);
        res.end('starting');
      }
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const { port } = srv.address();
      assert.equal(await isPortOpen(port, { host: '127.0.0.1' }), true);
      assert.equal(await probeHttpReady(`http://127.0.0.1:${port}/health`), true);
      assert.equal(await probeHttpReady(`http://127.0.0.1:${port}/other`), false);

      const streamT0 = Date.now();
      assert.equal(await probeHttpReady(`http://127.0.0.1:${port}/infinite-stream`, { timeoutMs: 5000 }), true);
      assert.ok(Date.now() - streamT0 < 1000, 'infinite stream probe must return immediately after reading headers');

      const readyRes = await waitForServerReady({
        port,
        readyUrl: `http://127.0.0.1:${port}/health`,
        timeoutMs: 2000,
      });
      assert.equal(readyRes.ready, true);
      assert.equal(readyRes.url, `http://127.0.0.1:${port}/health`);
    } finally {
      await new Promise((r) => srv.close(r));
    }

    // 进程退出立即返回，不空等 timeoutMs
    const deadPort = await getFreePort();
    const t0 = Date.now();
    const exitFast = await waitForServerReady({
      port: deadPort,
      timeoutMs: 10000,
      isExited: () => true,
    });
    assert.equal(exitFast.ready, false);
    assert.equal(exitFast.reason, 'process_exited');
    assert.ok(Date.now() - t0 < 1000);

    // AbortSignal 立即中断
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(
      () => waitForServerReady({ port: deadPort, timeoutMs: 10000, signal: ac.signal }),
      (err) => err?.name === 'AbortError' || err?.code === DEV_SERVER_ERROR_CODES.CANCELLED,
    );
  });
});

describe('supervisor.mjs — 真实 Node HTTP 子进程生命周期、临时 env、拓扑依赖与零残留清理', () => {
  it('完整生命周期：configure -> start（临时 env 仅内存传参未落盘 + HTTP 就绪 + URL 提取）-> logs 脱敏 -> stop -> dispose', async () => {
    await withTempDir('tg-ds-sup-', async (tmp) => {
      const ws = join(tmp, 'ws');
      mkdirSync(ws, { recursive: true });
      const scriptPath = join(ws, 'server.mjs');
      writeTempHttpServerScript(scriptPath);

      const port = await getFreePort();
      const creds = makeTestCredentials();
      const supervisor = createDevServerSupervisor();

      try {
        // configure 新增（不含秘密）
        const cfgRes = await supervisor.configure(ws, {
          action: 'upsert',
          server: {
            id: 'web',
            name: 'Test HTTP Server',
            command: process.execPath,
            args: [scriptPath, String(port)],
            cwd: '.',
            port,
            readyUrl: `http://127.0.0.1:${port}/health`,
            env: { TEST_TAG: 'web-main' },
          },
        });
        assert.equal(cfgRes.server.id, 'web');
        assert.equal(cfgRes.server.status, 'stopped');
        assert.deepEqual(cfgRes.server.envKeys, ['TEST_TAG']);
        assert.equal('env' in cfgRes.server, false);

        // start 时传入含凭据的临时 env（仅内存传递，绝不落盘、日志自动脱敏）
        const startRes = await supervisor.start(ws, 'web', {
          timeoutMs: 8000,
          env: {
            RUNTIME_TOKEN: creds.sk,
            LEAK_LINE: `boot_token=${creds.ghp}`,
            BIDI_LEAK_LINE: `bidi_token=${creds.bidiSk}`,
          },
        });

        assert.equal(startRes.ready, true);
        assert.equal(startRes.url, `http://127.0.0.1:${port}/health`);
        assert.equal(startRes.server.status, 'running');
        assert.ok(Number.isInteger(startRes.server.pid) && startRes.server.pid > 0);
        assert.equal(startRes.server.detectedUrl, `http://127.0.0.1:${port}/health`);
        assert.equal('env' in startRes.server, false);
        assert.equal(JSON.stringify(startRes).includes(creds.sk), false);

        // 核对磁盘 launch.json 绝未写入任何临时 env
        const diskLaunch = readFileSync(resolveDevServerConfigPaths(ws).configPath, 'utf8');
        assert.equal(diskLaunch.includes('RUNTIME_TOKEN'), false);
        assert.equal(diskLaunch.includes(creds.sk), false);
        assert.equal(diskLaunch.includes(creds.ghp), false);

        // 核对真实 HTTP 服务已收到临时 env 并提供服务
        const health = await httpGetJson(`http://127.0.0.1:${port}/health`);
        assert.equal(health.status, 200);
        assert.equal(health.body.ok, true);
        assert.equal(health.body.tag, 'web-main');
        assert.equal(health.body.hasRuntimeToken, true);
        assert.equal(health.body.runtimeTokenLen, creds.sk.length);

        // 幂等重复 start：不重起新进程，返回相同 pid
        const secondStart = await supervisor.start(ws, 'web');
        assert.equal(secondStart.server.pid, startRes.server.pid);
        assert.equal(secondStart.ready, true);

        // logs 检查：凭据（含 Bidi 粘连）已自动脱敏
        const logRes = await supervisor.logs(ws, 'web', { tail: 50 });
        assert.equal(logRes.id, 'web');
        assert.equal(logRes.status, 'running');
        const joinedLogs = logRes.lines.map((l) => l.text).join('\n');
        assert.equal(joinedLogs.includes(creds.ghp), false);
        assert.equal(joinedLogs.includes(creds.sk), false);
        assert.equal(joinedLogs.includes('9a8b7c6d5e4f3g2h1j0k1l2m3n'), false);
        assert.equal(joinedLogs.includes('[已脱敏:'), true);
        assert.equal(joinedLogs.includes('ready at'), true);

        // stop 清理进程树，端口立即释放
        const stopRes = await supervisor.stop(ws, 'web');
        assert.equal(stopRes.stopped, true);
        assert.equal(stopRes.server.status, 'stopped');
        assert.equal(stopRes.server.pid, null);
        assert.equal(await isPortOpen(port, { timeoutMs: 300 }), false);
      } finally {
        await supervisor.dispose();
        await supervisor.dispose(); // 幂等
      }
    });
  });

  it('支持 dependsOn 拓扑启动、环检测拒止与 dispose() 全部进程树零残留清理', async () => {
    await withTempDir('tg-ds-dep-', async (tmp) => {
      const ws = join(tmp, 'ws');
      mkdirSync(ws, { recursive: true });
      const scriptPath = join(ws, 'server.mjs');
      writeTempHttpServerScript(scriptPath);

      const dbPort = await getFreePort();
      const apiPort = await getFreePort();
      const webPort = await getFreePort();
      const supervisor = createDevServerSupervisor();

      try {
        await supervisor.configure(ws, {
          server: {
            id: 'db',
            command: process.execPath,
            args: [scriptPath, String(dbPort)],
            port: dbPort,
            env: { TEST_TAG: 'db' },
          },
        });
        await supervisor.configure(ws, {
          server: {
            id: 'api',
            command: process.execPath,
            args: [scriptPath, String(apiPort)],
            port: apiPort,
            dependsOn: ['db'],
            env: { TEST_TAG: 'api' },
          },
        });
        await supervisor.configure(ws, {
          server: {
            id: 'web',
            command: process.execPath,
            args: [scriptPath, String(webPort)],
            port: webPort,
            dependsOn: ['api'],
            env: { TEST_TAG: 'web' },
          },
        });

        // 拓扑启动 web -> 先启动 db、再启动 api、最后启动 web
        const startRes = await supervisor.start(ws, 'web', { timeoutMs: 10000 });
        assert.deepEqual(startRes.startedDependencies, ['db', 'api']);
        assert.equal(startRes.ready, true);
        assert.equal(await isPortOpen(dbPort), true);
        assert.equal(await isPortOpen(apiPort), true);
        assert.equal(await isPortOpen(webPort), true);

        // 环检测：构造 cycle-a <-> cycle-b，启动前直接报错且不拉起任何进程
        await supervisor.configure(ws, {
          server: { id: 'cycle-a', command: process.execPath, args: [scriptPath], dependsOn: ['cycle-b'] },
        });
        await supervisor.configure(ws, {
          server: { id: 'cycle-b', command: process.execPath, args: [scriptPath], dependsOn: ['cycle-a'] },
        });
        await assert.rejects(
          () => supervisor.start(ws, 'cycle-a'),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.DEPENDENCY_CYCLE,
        );

        // dispose() 一次停掉所有运行中的服务（db / api / web）
        await supervisor.dispose();
        assert.equal(await isPortOpen(dbPort, { timeoutMs: 300 }), false);
        assert.equal(await isPortOpen(apiPort, { timeoutMs: 300 }), false);
        assert.equal(await isPortOpen(webPort, { timeoutMs: 300 }), false);
      } finally {
        await supervisor.dispose();
      }
    });
  });

  it('list(includeDetected) 不把已配置 ID 重复放入 detected，且 legacy 只读条目禁止删除', async () => {
    await withTempDir('tg-ds-list-', async (tmp) => {
      const ws = join(tmp, 'ws');
      mkdirSync(join(ws, '.tiangong'), { recursive: true });
      writeFileSync(join(ws, 'package.json'), JSON.stringify({
        name: 'demo',
        scripts: { dev: 'vite', preview: 'vite preview' },
      }), 'utf8');
      writeFileSync(join(ws, '.tiangong', 'launch.json'), JSON.stringify({
        servers: [{ id: 'dev', command: 'npm', args: ['run', 'dev'], port: 5173 }],
      }), 'utf8');

      const supervisor = createDevServerSupervisor();
      try {
        const listed = await supervisor.list(ws, { includeDetected: true });
        assert.equal(listed.servers.length, 1);
        assert.equal(listed.servers[0].id, 'dev');
        assert.equal(listed.servers[0].readOnlySource, true);
        // 'dev' 已存在于配置，不应在 detected 中重复提示；仅 'preview' 在 detected 中
        assert.deepEqual(listed.detected.map((d) => d.id), ['preview']);

        await assert.rejects(
          () => supervisor.configure(ws, { action: 'delete', id: 'dev' }),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.READ_ONLY_SOURCE,
        );
      } finally {
        await supervisor.dispose();
      }
    });
  });

  it('无 preset 端口时自动从 stdout 提取本地 URL 并完成探针；崩溃退出回滚已启动依赖；手工篡改 cwd 逃逸启动拒止', async () => {
    await withTempDir('tg-ds-edge-', async (tmp) => {
      const ws = join(tmp, 'ws');
      const outside = join(tmp, 'outside');
      mkdirSync(ws, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const creds = makeTestCredentials();
      const scriptPath = join(ws, 'ephemeral.mjs');
      writeTempHttpServerScript(scriptPath);
      const crashScriptPath = join(ws, 'crash.mjs');
      writeFileSync(crashScriptPath, `console.error("fatal token=${creds.sk}"); process.exit(2);\n`, 'utf8');

      const depPort = await getFreePort();
      const supervisor = createDevServerSupervisor();

      try {
        // 1. 无 port/readyUrl，通过 stdout ANSI URL 自动提取并探针就绪
        await supervisor.configure(ws, {
          server: {
            id: 'ephemeral',
            command: process.execPath,
            args: [scriptPath, '0'],
            env: { TEST_TAG: 'ephemeral' },
          },
        });
        const ephRes = await supervisor.start(ws, 'ephemeral', { timeoutMs: 8000 });
        assert.equal(ephRes.ready, true);
        assert.match(ephRes.url, /^http:\/\/127\.0\.0\.1:\d+\/health$/);
        assert.equal(ephRes.server.detectedUrl, ephRes.url);
        await supervisor.stop(ws, 'ephemeral');

        // 2. 依赖启动成功但目标崩溃：自动回滚停止依赖，且日志与 lastError 脱敏
        await supervisor.configure(ws, {
          server: {
            id: 'ok-dep',
            command: process.execPath,
            args: [scriptPath, String(depPort)],
            port: depPort,
          },
        });
        await supervisor.configure(ws, {
          server: {
            id: 'crash-app',
            command: process.execPath,
            args: [crashScriptPath],
            dependsOn: ['ok-dep'],
          },
        });
        await assert.rejects(
          () => supervisor.start(ws, 'crash-app', { timeoutMs: 5000 }),
          (err) => {
            assert.equal(err?.code, DEV_SERVER_ERROR_CODES.START_FAILED);
            assert.equal(String(err.message).includes(creds.sk), false);
            return true;
          },
        );
        // 依赖服务已自动回滚关闭
        assert.equal(await isPortOpen(depPort, { timeoutMs: 300 }), false);
        const crashLogs = await supervisor.logs(ws, 'crash-app');
        assert.equal(crashLogs.status, 'error');
        assert.equal(crashLogs.lines.some((l) => l.text.includes('[已脱敏:')), true);

        // 3. 启动前篡改磁盘 launch.json 中的 cwd 为符号链接逃逸 + TOCTOU 将合法 cwd 目录替换为符号链接：start 必须拒止
        createDirLink(outside, join(ws, 'tampered-link'));
        const cfgPath = resolveDevServerConfigPaths(ws).configPath;
        const doc = JSON.parse(readFileSync(cfgPath, 'utf8'));
        doc.servers.push({
          id: 'tampered',
          name: 'Tampered',
          command: process.execPath,
          args: [scriptPath],
          cwd: 'tampered-link',
        });
        writeFileSync(cfgPath, JSON.stringify(doc, null, 2), 'utf8');
        const listAfterTamper = await supervisor.list(ws);
        assert.equal(listAfterTamper.servers.some((s) => s.id === 'tampered'), false);

        const toctouDir = join(ws, 'apps-web');
        const toctouMarker = join(ws, 'toctou-ran.flag');
        const toctouScript = join(ws, 'toctou-marker.mjs');
        writeFileSync(toctouScript, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(toctouMarker)}, 'ran');`, 'utf8');
        mkdirSync(toctouDir, { recursive: true });
        await supervisor.configure(ws, {
          server: { id: 'toctou-srv', command: process.execPath, args: [toctouScript], cwd: 'apps-web' },
        });
        rmSync(toctouDir, { recursive: true, force: true });
        createDirLink(outside, toctouDir);
        await assert.rejects(
          () => supervisor.start(ws, 'toctou-srv', { timeoutMs: 2000 }),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.PATH_VIOLATION || err?.code === DEV_SERVER_ERROR_CODES.NOT_FOUND,
          'TOCTOU symlink replacement of cwd must block startup',
        );
        assert.equal(existsSync(toctouMarker), false, 'TOCTOU symlink-escaped server must never spawn');
      } finally {
        await supervisor.dispose();
      }
    });
  });

  it('[C-1] Windows cmd.exe 注入与 %VAR% 展开阻断（npm CLI 直走 Node + .cmd 严格拒止元字符）', async () => {
    await withTempDir('tg-ds-c1-', async (tmp) => {
      const ws = join(tmp, 'ws');
      mkdirSync(ws, { recursive: true });
      const batchPath = join(ws, 'noop.cmd');
      writeFileSync(batchPath, '@echo off\r\necho SAFE_BATCH_RAN\r\n', 'utf8');

      const supervisor = createDevServerSupervisor();
      try {
        if (process.platform === 'win32') {
          const injectionCases = [
            { id: 'inj-1', command: batchPath, args: ['--version', '&echo', 'INJECTED_1'] },
            { id: 'inj-2', command: batchPath, args: ['--version', 'a" & echo INJECTED_2 & "b'] },
            { id: 'inj-3', command: 'echo&echo INJECTED_3.cmd', args: [] },
            { id: 'inj-4', command: batchPath, args: ['%RUNTIME_TOKEN%'] },
          ];

          for (const tc of injectionCases) {
            await supervisor.configure(ws, { server: tc });
            await assert.rejects(
              () => supervisor.start(ws, tc.id, { env: { RUNTIME_TOKEN: 'SECRET_VAL_999' }, timeoutMs: 2000 }),
              (err) => err?.code === DEV_SERVER_ERROR_CODES.VALIDATION,
              `expected VALIDATION rejection for ${tc.id}`,
            );
          }

          // 若宿主机安装了 npm（紧邻 node.exe 或 PATH 中），验证 npm 走 process.execPath 不触发 cmd.exe 注入/展开
          await supervisor.configure(ws, {
            server: {
              id: 'npm-inj',
              command: 'npm',
              args: ['--version', '&echo', 'INJECTED_1'],
            },
          });
          await assert.rejects(
            () => supervisor.start(ws, 'npm-inj', { timeoutMs: 5000 }),
            (err) => err?.code === DEV_SERVER_ERROR_CODES.START_FAILED,
          );
          const npmLogs = await supervisor.logs(ws, 'npm-inj');
          assert.equal(npmLogs.lines.some((l) => l.text.includes('INJECTED_1')), false);
        }
      } finally {
        await supervisor.dispose();
      }
    });
  });

  it('[M-1] & [M-2] serverId/envKey Bidi 凭据脱敏阻断、探针超时必杀进程且回滚依赖、并发 start/stop 零孤儿', async () => {
    await withTempDir('tg-ds-m1m2-', async (tmp) => {
      const ws = join(tmp, 'ws');
      mkdirSync(ws, { recursive: true });
      const creds = makeTestCredentials();
      const scriptPath = join(ws, 'server.mjs');
      writeTempHttpServerScript(scriptPath);
      const silentScriptPath = join(ws, 'silent.mjs');
      const pidMarkerPath = join(ws, 'silent.pid');
      writeFileSync(
        silentScriptPath,
        `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(pidMarkerPath)}, String(process.pid), 'utf8');\nsetInterval(() => {}, 10000);\n`,
        'utf8',
      );

      const depPort = await getFreePort();
      const appPort = await getFreePort();
      const deadPort = await getFreePort();
      const supervisor = createDevServerSupervisor();

      try {
        // [M-1] serverId 含 Bidi 粘连凭据：start/stop/logs 均直接拒止且绝不回显明文
        const badId = `abc\u202E${creds.sk}`;
        for (const callFn of [
          () => supervisor.start(ws, badId),
          () => supervisor.stop(ws, badId),
          () => supervisor.logs(ws, badId),
        ]) {
          await assert.rejects(callFn, (err) => {
            assert.equal(err?.code, DEV_SERVER_ERROR_CODES.SECRET_DETECTED);
            assert.equal(String(err.message).includes(creds.sk), false);
            assert.equal(JSON.stringify(err.details || {}).includes(creds.sk), false);
            return true;
          });
        }

        await assert.rejects(() => supervisor.start(ws, 'abc\u202Edef'), (err) => err?.code === DEV_SERVER_ERROR_CODES.VALIDATION);
        await assert.rejects(
          () => supervisor.start(ws, 'missing', { env: { ['BAD\u202EKEY']: '1' } }),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.VALIDATION,
        );

        // [M-2] 依赖 dep 正常启动，但主服务 timeout-srv 探针超时：必须杀掉 timeout-srv 子进程并回滚关闭 dep
        await supervisor.configure(ws, {
          server: { id: 'dep-ok', command: process.execPath, args: [scriptPath, String(depPort)], port: depPort },
        });
        await supervisor.configure(ws, {
          server: {
            id: 'timeout-srv',
            command: process.execPath,
            args: [silentScriptPath],
            port: deadPort,
            dependsOn: ['dep-ok'],
          },
        });
        await assert.rejects(
          () => supervisor.start(ws, 'timeout-srv', { timeoutMs: 350 }),
          (err) => err?.code === DEV_SERVER_ERROR_CODES.START_FAILED,
        );
        const spawnedTimeoutPid = Number(readFileSync(pidMarkerPath, 'utf8').trim());
        assert.ok(Number.isInteger(spawnedTimeoutPid) && spawnedTimeoutPid > 0);
        // 等待 OS 回收进程句柄
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(isPidAlive(spawnedTimeoutPid), false, 'timed-out child must be terminated (no orphan)');
        assert.equal(await isPortOpen(depPort, { timeoutMs: 300 }), false, 'started dependency must be rolled back');
        const listAfterTimeout = await supervisor.list(ws);
        const timeoutEntry = listAfterTimeout.servers.find((s) => s.id === 'timeout-srv');
        assert.equal(timeoutEntry.status, 'error');
        assert.equal(timeoutEntry.pid, null);

        // [M-2] & [m-4] 并发 start() 第二路返回 alreadyRunning: true；并发 stop() 后再 start() 正常收敛
        await supervisor.configure(ws, {
          server: { id: 'shared-app', command: process.execPath, args: [scriptPath, String(appPort)], port: appPort },
        });
        const [r1, r2] = await Promise.all([
          supervisor.start(ws, 'shared-app', { timeoutMs: 8000 }),
          supervisor.start(ws, 'shared-app', { timeoutMs: 8000 }),
        ]);
        assert.equal(r1.ready, true);
        assert.equal(r2.ready, true);
        assert.equal(r1.server.pid, r2.server.pid);
        assert.equal(r1.alreadyRunning === true || r2.alreadyRunning === true, true, 'Second concurrent start must report alreadyRunning: true');

        // [m-4] dependsOn 启动期间目标服务被 configure('delete') 删除：不得拉起已删除服务且自动回滚已启依赖
        const slowDepPort = await getFreePort();
        const slowDepScript = join(ws, 'slow-dep.mjs');
        writeFileSync(
          slowDepScript,
          `import http from 'node:http';\nsetTimeout(() => {\n  const s = http.createServer((_req, res) => { res.statusCode = 200; res.end('ok'); });\n  s.listen(${slowDepPort}, '127.0.0.1', () => console.log('READY http://127.0.0.1:${slowDepPort}'));\n}, 220);\n`,
          'utf8',
        );
        await supervisor.configure(ws, {
          server: { id: 'slow-dep', command: process.execPath, args: [slowDepScript], port: slowDepPort },
        });
        await supervisor.configure(ws, {
          server: { id: 'to-delete-app', command: process.execPath, args: [silentScriptPath], dependsOn: ['slow-dep'] },
        });
        const startDeletedPromise = supervisor.start(ws, 'to-delete-app', { timeoutMs: 8000 });
        await new Promise((r) => setTimeout(r, 60));
        await supervisor.configure(ws, { action: 'delete', id: 'to-delete-app' });
        await assert.rejects(
          () => startDeletedPromise,
          (err) => err?.code === DEV_SERVER_ERROR_CODES.NOT_FOUND,
          'Deleted server must not be spawned after dependency startup completes',
        );
        assert.equal(await isPortOpen(slowDepPort, { timeoutMs: 300 }), false, 'Dependency started for deleted target must roll back');

        const stopP = supervisor.stop(ws, 'shared-app');
        const restartRes = await supervisor.start(ws, 'shared-app', { timeoutMs: 8000 });
        await stopP;
        assert.equal(restartRes.ready, true);
        assert.equal(await isPortOpen(appPort, { timeoutMs: 400 }), true);
      } finally {
        await supervisor.dispose();
      }
    });
  });
});
