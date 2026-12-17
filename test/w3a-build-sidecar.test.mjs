import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import zlib from 'node:zlib';
import { transform } from 'esbuild';

const dist = new URL('../dist/', import.meta.url);
const sidecar = new URL('sidecar.mjs', dist);

test('Sidecar：新增 32 KiB JS 后仍可由 v0.12.1 更新器校验', () => {
  // 原样使用旧正则。W3a 构建只需增加 20 KiB 就会溢栈，追加合法注释在内存中复现。
  const padding = Buffer.from('/*' + ' '.repeat(32 * 1024 - 4) + '*/');
  const enlarged = Buffer.concat([readFileSync(sidecar), padding]);
  const legacyBase64Re = /^([A-Za-z0-9+/]{4})*([A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
  assert.equal(legacyBase64Re.test(enlarged.toString('base64')), true);
});

test('Sidecar：模块加载仅解压一次，三个客户端与实际前端构建产物逐字节相同', async (t) => {
  const overview = await transform(readFileSync(new URL('../src/sidecar/overview-client.js', import.meta.url)), {
    loader: 'js', charset: 'utf8', target: 'es2022', minify: true
  });
  const expected = [
    Buffer.from(overview.code),
    readFileSync(new URL('sidebar-panel.js', dist)),
    readFileSync(new URL('session-tabs.js', dist))
  ];
  // 只观察真实解压调用，导入产物时不启动 Sidecar。
  const previous = process.env.TIANGONG_SIDECAR_NO_AUTOSTART;
  const decompress = t.mock.method(zlib, 'brotliDecompressSync');
  try {
    process.env.TIANGONG_SIDECAR_NO_AUTOSTART = '1';
    syncBuiltinESMExports();
    await import(sidecar);
    await import(sidecar);
    const calls = decompress.mock.calls;
    assert.equal(calls.length, expected.length);
    for (const bytes of expected) {
      const matches = calls.filter(({ result }) => bytes.equals(result));
      assert.equal(matches.length, 1, `应恰好还原一份 ${bytes.length} 字节的客户端`);
      assert.equal(matches[0].arguments[1].maxOutputLength, bytes.length);
    }
  } finally {
    decompress.mock.restore();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.TIANGONG_SIDECAR_NO_AUTOSTART;
    else process.env.TIANGONG_SIDECAR_NO_AUTOSTART = previous;
  }
});

test('Sidecar：拒绝大小、摘要或身份不符的资源，单个脚本损坏不影响其余客户端', async () => {
  const { unpackEmbeddedClients } = await import('../src/sidecar/embedded-clients.mjs');
  const source = 'const id = "session-tabs-bar"; // 会话';
  const tabs = {
    size: Buffer.byteLength(source),
    sha256: createHash('sha256').update(source).digest('hex'),
    data: zlib.brotliCompressSync(source).toString('base64')
  };
  const empty = { overview: '', sidebar: '', tabs: '' };
  for (const json of ['{', 'null', '{}']) assert.deepEqual(unpackEmbeddedClients(json), empty);
  for (const invalid of [{ size: tabs.size - 1 }, { size: tabs.size + 1 }, { sha256: '0'.repeat(64) }]) {
    assert.deepEqual(unpackEmbeddedClients(JSON.stringify({ tabs: { ...tabs, ...invalid } })), empty);
  }
  const mixed = { overview: tabs, sidebar: { ...tabs, data: '' }, tabs };
  assert.deepEqual(unpackEmbeddedClients(JSON.stringify(mixed)), { ...empty, tabs: source });
});
