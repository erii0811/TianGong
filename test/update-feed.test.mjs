import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { compareVersions, fetchUpdate, verifyEnvelope } from '../src/dsh/update/feed.mjs';

const issuer = generateKeyPairSync('ed25519'), approver = generateKeyPairSync('ed25519');
const pem = pair => pair.publicKey.export({ type: 'spki', format: 'pem' });
const keys = { issuer: pem(issuer), approver: pem(approver) };
const now = 1_800_000_000_000, day = 86_400_000;
const options = { current: '0.2.0-alpha.1', channel: 'stable', now, keys };
const listing = 'https://api.github.com/repos/erii0811/TianGong/releases?per_page=100';
const download = 'https://github.com/erii0811/TianGong/releases/download/';
const bytes = Buffer.from([31, 139, 8, 0, 1, 2, 3, 255]);
const packageName = version => 'erii0811-tiangong-dsh-' + version + '.tgz';

function statement(version = '0.2.0') {
  return {
    schema: 'tiangong-dsh-update-v1', repository: 'erii0811/TianGong', name: '@erii0811/tiangong-dsh',
    version, tag: 'dsh-v' + version, asset: packageName(version), bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'), issuedAt: now, expiresAt: now + 90 * day,
  };
}

function signed(data = statement()) {
  const signature = pair => sign(null, Buffer.from(JSON.stringify(data)), pair.privateKey).toString('base64');
  return { statement: data, issuer: signature(issuer), approver: signature(approver) };
}

function release(version = '0.2.0') {
  const tag = 'dsh-v' + version;
  const asset = (name, size) => ({ name, size, state: 'uploaded', browser_download_url: download + tag + '/' + name });
  return {
    tag_name: tag, draft: false, prerelease: version.includes('-rc.'),
    assets: [asset('tiangong-update.json'), asset(packageName(version), bytes.length)],
  };
}

// 每次请求必须显式命中预设离线路径。测试不会向真实服务器发出请求。
function fixture({ version = '0.2.0', releases = [release(version)], envelope = signed(statement(version)), body = bytes } = {}) {
  const prefix = download + 'dsh-v' + version + '/';
  const manifest = prefix + 'tiangong-update.json', archive = prefix + packageName(version);
  const routes = new Map([
    [listing, () => Response.json(releases)],
    [manifest, () => Response.json(envelope)],
    [archive, () => new Response(body)],
  ]);
  const calls = [];
  const request = async (url, init) => {
    calls.push(url);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.credentials, 'omit');
    assert.equal(init.referrerPolicy, 'no-referrer');
    assert.ok(init.signal instanceof AbortSignal);
    assert.equal(new Headers(init.headers).get('authorization'), null);
    assert.ok(routes.has(url), '请求地址超出离线夹具');
    return routes.get(url)(init);
  };
  return {
    manifest, archive, routes, calls, envelope,
    run: extra => fetchUpdate({ ...options, ...extra, request }),
  };
}

test('按数值比较版本和预发行序号，拒绝非规范版本', () => {
  const ordered = ['0.2.0-alpha.12', '0.2.0-rc.0', '0.2.0-rc.9', '0.2.0-rc.10', '0.2.0', '0.2.1', '0.10.0', '1.0.0'];
  for (const [i, a] of ordered.entries()) {
    for (const [j, b] of ordered.entries()) assert.equal(Math.sign(compareVersions(a, b)), Math.sign(i - j));
  }
  for (const bad of ['0.02.0', 'v0.2.0', '1.2', '1.2.3-beta.1', '1.2.3-rc.01', '1.2.3+1',
    '9007199254740992.1.0', '1.2.3/../../', '1.2.3\n', null]) {
    assert.throws(() => compareVersions(bad, '0.2.0'));
  }
});

test('稳定渠道只取正式版，RC 渠道取最高的正式版或 RC，不受列表顺序影响', async () => {
  const releases = [release('0.2.1-rc.10'), release('0.2.0-rc.9'), release('0.2.0'), release('0.2.1-rc.9'),
    { ...release('3.0.0'), draft: true }, release('1.0.0-alpha.9'), { tag_name: 'v9.9.9' }];
  for (const [channel, version, list] of [
    ['stable', '0.2.0', releases],
    ['rc', '0.2.1-rc.10', releases],
    ['rc', '0.2.0', releases.slice(1, 3)],
  ]) {
    const f = fixture({ version, releases: list });
    const result = await f.run({ channel });
    assert.deepEqual(result, { bytes, envelope: f.envelope });
    assert.deepEqual(f.calls, [listing, f.manifest, f.archive]);
    assert.deepEqual(verifyEnvelope(result.envelope, { ...options, channel }), statement(version));
  }
});

test('不重装、不降级、不切换到更低的正式版，不跟随任意标签', async () => {
  const f = fixture({ releases: [release(), release('0.1.0'), release('0.3.0-rc.9'), release('1.0.0-rc.2/other')] });
  assert.equal(await f.run({ current: '0.2.0' }), null);
  assert.equal(await f.run({ current: '0.3.0-rc.8' }), null);
  assert.equal(await f.run({ current: '0.3.0-rc.9', channel: 'rc' }), null);
  assert.deepEqual(f.calls, [listing, listing, listing]);
});

test('公钥必须由本地提供且角色独立，错误渠道或信任配置在联网前失败', async () => {
  const f = fixture();
  for (const bad of [
    { channel: 'alpha' }, { current: '' }, { keys: null }, { keys: { issuer: keys.issuer } },
    { keys: { ...keys, approver: keys.issuer.replaceAll('\n', '\r\n') } },
    { keys: { ...keys, issuer: issuer.privateKey.export({ type: 'pkcs8', format: 'pem' }) } },
    { keys: { ...keys, issuer: keys.issuer + keys.approver } },
    { keys: { ...keys, approver: pem(generateKeyPairSync('ed448')) } },
  ]) await assert.rejects(f.run(bad));
  assert.deepEqual(f.calls, []);
});

test('双签绑定角色、字段顺序、摘要与时间，拒绝串签、非标准 base64 和未签扩展', () => {
  const valid = signed();
  assert.equal(verifyEnvelope(valid, options), valid.statement);
  const { schema, ...rest } = valid.statement;
  const wrapped = Object.assign(Object.create({ toJSON: () => valid.statement }), valid.statement, { bytes: 1 });
  for (const bad of [
    null, {}, { ...valid, statement: null }, { ...valid, keys }, { ...valid, issuer: null },
    { ...valid, statement: wrapped },
    { ...valid, issuer: valid.approver }, { ...valid, approver: valid.issuer },
    { ...valid, issuer: valid.issuer.slice(0, -2) }, { ...valid, approver: valid.approver + '\n' },
    { ...valid, statement: { ...valid.statement, sha256: '0'.repeat(64) } },
    signed({ ...rest, schema }), signed({ ...valid.statement, url: 'https://example.com/' }),
  ]) assert.throws(() => verifyEnvelope(bad, options));
  assert.throws(() => verifyEnvelope(valid, { ...options, now: now - 1 }));
  assert.throws(() => verifyEnvelope(valid, { ...options, now: valid.statement.expiresAt }));
  assert.throws(() => verifyEnvelope(valid, { ...options, current: '0.2.0' }));
  assert.throws(() => verifyEnvelope(signed(statement('0.2.0-rc.9')), options));
  assert.throws(() => verifyEnvelope(signed(statement('0.2.0-alpha.9')), { ...options, channel: 'rc' }));
});

test('即使双签有效，跨项目、跨标签、超期或无效的声明均不能触发包体下载', async () => {
  for (const patch of [
    { schema: 'v2' }, { repository: 'other/TianGong' }, { name: 'other' }, { tag: 'dsh-v0.2.1' },
    { asset: '../other.tgz' }, { bytes: 0 }, { bytes: 1.5 }, { bytes: bytes.length - 1 }, { bytes: 16 * 1024 * 1024 + 1 },
    { sha256: 'z'.repeat(64) }, { issuedAt: now + 1 }, { issuedAt: now - 0.5 },
    { expiresAt: now + 90 * day + 1 }, { expiresAt: now }, statement('0.2.2'),
  ]) {
    const f = fixture({ envelope: signed({ ...statement(), ...patch }) });
    await assert.rejects(f.run());
    assert.deepEqual(f.calls, [listing, f.manifest]);
  }
  const f = fixture({ envelope: { ...signed(), approver: signed().issuer } });
  await assert.rejects(f.run(), /双签名/);
  assert.deepEqual(f.calls, [listing, f.manifest]);
});

test('最高版本元数据无效时拒绝下载，不能退回较低版本', async () => {
  for (const mutate of [
    r => { r.prerelease = true; }, r => { delete r.draft; }, r => { r.assets.pop(); },
    r => { r.assets.push(r.assets[0]); }, r => { r.assets[1].state = 'open'; },
    r => { r.assets[0].size = 16385; }, r => { r.assets[1].size = 17 * 1024 * 1024; },
    r => { r.assets[1].digest = 'other'; },
    r => { r.assets[0].browser_download_url = 'https://example.com/tiangong-update.json'; },
    r => { r.assets[1].browser_download_url = release().assets[1].browser_download_url; },
    r => { r.assets[1].browser_download_url += '?redirect=evil'; },
  ]) {
    const highest = release('0.2.1');
    mutate(highest);
    const f = fixture({ releases: [release(), highest] });
    await assert.rejects(f.run());
    assert.deepEqual(f.calls, [listing]);
  }
});

test('GitHub 提供附件摘要时额外核对，摘要不一致则不下载更新包', async () => {
  const r = release();
  const f = fixture({ releases: [r] });
  r.assets[0].digest = 'sha256:' + createHash('sha256').update(JSON.stringify(f.envelope)).digest('hex');
  r.assets[1].digest = 'sha256:' + '0'.repeat(64);
  await assert.rejects(f.run(), /附件不符/);
  assert.deepEqual(f.calls, [listing, f.manifest]);
  r.assets[1].digest = 'sha256:' + f.envelope.statement.sha256;
  assert.deepEqual((await f.run()).bytes, bytes);
  r.assets[0].digest = 'sha256:' + '0'.repeat(64);
  await assert.rejects(f.run(), /摘要不符/);
});

test('只允许附件单次跳往 GitHub 资产域，API 跳转、二次跳转及伪造域名均被拒绝', async () => {
  const cdn = 'https://release-assets.githubusercontent.com/github-production-release-asset/1/archive?sig=temporary';
  const good = fixture();
  good.routes.set(good.archive, () => Response.redirect(cdn));
  good.routes.set(cdn, () => new Response(bytes));
  assert.deepEqual((await good.run()).bytes, bytes);
  assert.deepEqual(good.calls, [listing, good.manifest, good.archive, cdn]);
  const api = fixture();
  api.routes.set(listing, () => Response.redirect(cdn));
  await assert.rejects(api.run());
  assert.deepEqual(api.calls, [listing]);
  const loop = fixture();
  loop.routes.set(loop.manifest, () => Response.redirect(cdn));
  loop.routes.set(cdn, () => Response.redirect(cdn));
  await assert.rejects(loop.run());
  assert.deepEqual(loop.calls, [listing, loop.manifest, cdn]);
  for (const url of [
    'http://release-assets.githubusercontent.com/path', 'https://release-assets.githubusercontent.com.evil.example/',
    'https://release-assets.githubusercontent.com@evil.example/', 'https://me@objects.githubusercontent.com/path',
    'https://objects.githubusercontent.com:444/', 'https://github.com/other/repo', 'http://127.0.0.1/', 'file:///archive',
  ]) {
    const f = fixture();
    f.routes.set(f.manifest, () => Response.redirect(url));
    await assert.rejects(f.run());
    assert.deepEqual(f.calls, [listing, f.manifest]);
  }
});

test('拒绝损坏的 JSON、重复键、非法编码、过大响应和非 200 状态', async () => {
  for (const respond of [
    () => new Response('{'), () => new Response('[{"tag_name":"other","tag_name":"abc"}]'),
    () => new Response(Uint8Array.of(0xff)), () => new Response('[]', { status: 206 }),
    () => new Response('[]', { status: 403 }), () => new Response('[]', { headers: { 'content-length': '4194305' } }),
  ]) {
    const f = fixture();
    f.routes.set(listing, respond);
    await assert.rejects(f.run());
    assert.deepEqual(f.calls, [listing]);
  }
  const f = fixture();
  f.routes.set(f.manifest, () => new Response(Buffer.alloc(16385)));
  await assert.rejects(f.run(), /超过大小限制/);
  assert.deepEqual(f.calls, [listing, f.manifest]);
});

test('下载后拒绝包体截断、追加或等长篡改', async () => {
  for (const body of [bytes.subarray(1), Buffer.concat([bytes, bytes]), Buffer.alloc(bytes.length)]) {
    const f = fixture({ body });
    await assert.rejects(f.run(), /大小|摘要/);
    assert.deepEqual(f.calls, [listing, f.manifest, f.archive]);
  }
});

test('包体下载结束前声明已过期时拒绝结果', async t => {
  const f = fixture();
  let clock = now;
  t.mock.method(Date, 'now', () => clock);
  f.routes.set(f.archive, () => {
    clock = f.envelope.statement.expiresAt;
    return new Response(bytes);
  });
  await assert.rejects(f.run({ now: undefined }), /已过期/);
  assert.deepEqual(f.calls, [listing, f.manifest, f.archive]);
});

test('请求尚无响应且忽略取消时，宿主可以终止等待', async () => {
  const controller = new AbortController();
  const f = fixture();
  f.routes.set(listing, () => {
    controller.abort();
    return new Promise(() => {});
  });
  await assert.rejects(f.run({ signal: controller.signal }), { name: 'AbortError' });
  assert.deepEqual(f.calls, [listing]);
});

test('取消与超时会终止正在读取的响应，已取消的调用不联网', async t => {
  const stopped = fixture();
  await assert.rejects(stopped.run({ signal: AbortSignal.abort() }), { name: 'AbortError' });
  assert.deepEqual(stopped.calls, []);
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', ms => {
    assert.equal(ms, 30_000);
    return timeout.signal;
  });
  for (const kind of ['AbortError', 'TimeoutError']) {
    const caller = new AbortController();
    const f = fixture();
    let cancelled = false;
    f.routes.set(f.manifest, () => new Response(new ReadableStream({
      start() {
        setImmediate(() => (kind === 'AbortError' ? caller : timeout).abort(new DOMException(kind, kind)));
      },
      cancel() { cancelled = true; },
    })));
    await assert.rejects(f.run({ signal: caller.signal }), { name: kind });
    assert.equal(cancelled, true);
    assert.deepEqual(f.calls, [listing, f.manifest]);
  }
});
