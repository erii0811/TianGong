import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEV_SERVER_ERROR_CODES } from '../src/dsh/dev-servers/config.mjs';
import { createDevServerSupervisor } from '../src/dsh/dev-servers/supervisor.mjs';

async function fixture(t, mode, config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'tg-ready-'));
  const supervisor = createDevServerSupervisor();
  t.after(async () => {
    await supervisor.dispose();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  writeFileSync(join(root, 'server.mjs'), `
    import { createServer } from 'node:http';
    import { existsSync, writeFileSync } from 'node:fs';
    const mode = process.argv[2];
    writeFileSync('started', String(process.pid));
    setInterval(() => {}, 10000);
    if (mode !== 'silent') {
      const server = createServer((req, res) => {
        if (mode === 'timeout') return;
        res.writeHead(mode === 'ok' && !existsSync('down') && req.url === '/health' ? 200 : 503);
        res.end();
      });
      server.listen(0, '127.0.0.1', () => {
        const url = 'http://127.0.0.1:' + server.address().port + '/health';
        if (mode === 'closed') server.close(() => console.log(url));
        else console.log(url);
      });
    }
  `);
  await supervisor.configure(root, {
    server: { id: 'local', command: process.execPath, args: ['server.mjs', mode], ...config },
  });
  return {
    root,
    reconfigure: () => supervisor.configure(root, { server: { id: 'local', command: process.execPath, args: ['other.mjs'] } }),
    start: () => supervisor.start(root, 'local', { timeoutMs: mode === 'silent' ? 400 : 1200 }),
    stop: () => supervisor.stop(root, 'local'),
    list: () => supervisor.list(root),
  };
}

for (const [mode, description] of [
  ['silent', '仅进程存活'],
  ['closed', '日志地址未监听'],
  ['timeout', '日志地址可连接但 HTTP 超时'],
  ['unavailable', '日志地址返回 HTTP 503'],
  ['ok', '日志地址返回 HTTP 200'],
]) {
  test(`${description}，首次与重复启动均按探测结果报告就绪`, async t => {
    const { start, stop, list } = await fixture(t, mode);
    const first = await start();
    assert.equal(first.alreadyRunning, false);
    assert.equal(first.server.status, 'running');
    assert.ok(first.server.pid > 0);
    if (mode !== 'silent') assert.match(first.server.detectedUrl, /^http:\/\/127\.0\.0\.1:\d+\/health$/);
    assert.equal(first.ready, mode === 'ok', 'initial readiness requires a positive probe');
    assert.equal(first.server.ready, first.ready, 'initial server flag must match the probe');
    const again = await start();
    assert.equal(again.alreadyRunning, true);
    assert.equal(again.server.pid, first.server.pid);
    assert.equal(again.ready, mode === 'ok', 'restart readiness requires a positive probe');
    assert.equal((await list()).servers[0].ready, again.ready);
    assert.equal((await stop()).server.ready, false);
    assert.equal((await list()).servers[0].pid, null);
  });
}

for (const field of ['port', 'readyUrl']) {
  test(`配置的 ${field} 已由其他进程监听时拒绝启动，原服务保持运行`, async t => {
    const existing = createServer((req, res) => res.end('original'));
    existing.listen(0, '127.0.0.1');
    await once(existing, 'listening');
    t.after(() => new Promise(resolve => existing.close(resolve)));
    const port = existing.address().port;
    const readyUrl = `http://127.0.0.1:${port}/health`;
    const { root, start, list } = await fixture(t, 'silent', field === 'port' ? { port } : { readyUrl });
    await assert.rejects(start(), { code: DEV_SERVER_ERROR_CODES.START_FAILED });
    assert.equal(existsSync(join(root, 'started')), false);
    const [failed] = (await list()).servers;
    assert.equal(failed.pid, null);
    assert.equal(failed.ready, false);
    assert.equal(existing.listening, true);
  });
}

test('运行期间不能把新配置关联到旧进程，停止后可修改', async t => {
  const h = await fixture(t, 'silent');
  const { server } = await h.start();
  await assert.rejects(h.reconfigure(), { code: DEV_SERVER_ERROR_CODES.VALIDATION });
  assert.deepEqual((await h.list()).servers[0].args, server.args);
  await h.stop();
  assert.deepEqual((await h.reconfigure()).server.args, ['other.mjs']);
});

test('运行中健康端点从 200 变成 503，列表和再次启动同步撤销就绪', async t => {
  const h = await fixture(t, 'ok');
  const initial = await h.start();
  assert.equal(initial.ready, true);
  writeFileSync(join(h.root, 'down'), '');
  assert.equal((await h.list()).servers[0].ready, false, '503 must revoke readiness');
  const latest = await h.start();
  assert.equal(latest.server.pid, initial.server.pid);
  assert.equal(latest.ready, false);
  assert.equal(latest.server.ready, false);
});
