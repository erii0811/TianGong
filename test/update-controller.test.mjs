import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cpSync, mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, realpathSync } from 'node:fs';
import { controller } from '../src/dsh/update/controller.mjs';
import { acquire, distribution, snapshot, stage } from '../src/dsh/update/storage.mjs';
import { PACKAGE_NAME } from '../src/dsh/shared/constants.mjs';
import { mockReleases } from './fixtures/update-release.mjs';
import { githubReleases } from './fixtures/github-releases.mjs';
import { prepare, assemble, verifyDelivery } from '../scripts/prepare-update.mjs';
import { buildController } from '../scripts/build-updates.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const next = '0.3.0-rc.1', old = '0.2.0';
function archive(version, overrides = {}) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)));
  const chunks = [];
  for (const [name, data] of [
    ['package.json', JSON.stringify({ ...pkg, version, ...overrides })],
    ['cordis.patch.yml', readFileSync(new URL('../cordis.patch.yml', import.meta.url))],
    ['lib/index.js', 'host'], ['lib/client.js', 'client'], ['src/dsh/test.mjs', 'nested'],
  ]) {
    const h = Buffer.alloc(512), bytes = Buffer.from(data);
    h.write('package/' + name);
    h.write(bytes.length.toString(8).padStart(11, '0'), 124);
    h.fill(32, 148, 156);
    h.write('0', 156);
    h.write('ustar\x0000', 257);
    h.write(h.reduce((sum, n) => sum + n, 0).toString(8).padStart(6, '0') + '\0 ', 148);
    chunks.push(h, bytes, Buffer.alloc((512 - bytes.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}

function lab(t) {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), 'tg-update-'));
  const root = join(dir, 'state'), path = join(dir, 'base'), body = archive(old);
  const initial = { path, archive: join(dir, 'base.tgz'), sha256: sha(body) };
  mkdirSync(root);
  writeFileSync(initial.archive, body);
  for (const [name, data] of distribution(initial.archive, initial.sha256).entries) {
    const file = join(path, name);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, data);
  }
  const sentinel = join(dir, 'memory-skills-and-settings');
  writeFileSync(sentinel, 'untouched');
  const feed = mockReleases(), policy = { root, initial, keys: feed.keys, channel: 'rc' };
  const row = (path, version) => ({ source: 'link:' + path, name: PACKAGE_NAME, installed: true,
    version, removable: true, enabled: true, availability: 'profile' });
  const mock = { row: row(path, old), agents: [], busy: false, moves: [], clock: new Map() };
  const events = new Map();
  const manager = {
    async listBundles() { mock.onList?.(); return mock.row ? [mock.row] : []; },
    async removeBundle(name) {
      assert.equal(name, PACKAGE_NAME);
      mock.moves.push('remove');
      mock.row = null;
      await mock.onRemove?.();
      return { application: 'applied', changed: true };
    },
    async installBundle(path, opts) {
      assert.deepEqual(opts, { enabled: true });
      const { version } = JSON.parse(readFileSync(join(path, 'package.json')));
      mock.moves.push(version);
      mock.row = row(path, version);
      await mock.onInstall?.(version);
      return { application: 'applied', changed: true };
    },
  };
  mock.jobs = { list: () => [] };
  const ctx = {
    get: key => ({ pluginManager: manager, hmr: true, jobs: mock.jobs, agents: { list: () => mock.agents } })[key],
    emit: (key, report) => {
      if (key === 'tiangong-dsh/update-ready' && mock.row && mock.row.version !== mock.unhealthy)
        report({ version: mock.row.version, busy: mock.busy });
      else events.get(key)?.(report);
    },
    on: (key, fn) => { events.set(key, fn); return () => events.delete(key); },
    connection: { fetch: { register: route => { mock.route = route; return () => { mock.route = null; }; } } },
  };
  const open = (request = feed.request) => {
    const app = controller(ctx, policy, { request,
      schedule(fn, ms) { mock.clock.set(fn, ms); return fn; }, cancel(fn) { mock.clock.delete(fn); } });
    mock.app = app;
    return app;
  };
  feed.publish(next, archive(next));
  t.after(async () => {
    await mock.app?.dispose();
    assert.equal(events.size, 0);
    assert.equal(mock.clock.size, 0);
    assert.equal(readFileSync(sentinel, 'utf8'), 'untouched');
    assert.equal(sha(readFileSync(initial.archive)), initial.sha256);
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, mock, ctx, events, policy, feed, open, row };
}

function nativeLab(t) {
  const unit = lab(t);
  const { policy, mock, dir } = unit;
  const profile = join(dir, 'profile');
  const files = join(profile, 'node_modules', PACKAGE_NAME);
  cpSync(policy.initial.path, files, { recursive: true });
  mock.row.source = 'file:' + join(dir, 'removed-download.tgz');
  delete policy.initial;
  delete policy.keys;
  Object.assign(policy, { profile, mode: 'github' });
  const feed = githubReleases();
  feed.publish(old, archive(old));
  const release = feed.publish(next, archive(next));
  return { ...unit, files, feed, release, start: () => unit.open(feed.request) };
}

test('普通安装首次校验已装文件，等待空闲后复核并自动更新，重启不重复安装', async t => {
  const { start, mock, feed, files } = nativeLab(t);
  const app = start();
  mock.busy = true;
  await app.run();
  assert.equal(app.view().mode, 'github');
  assert.equal(app.view().status, 'pending');
  assert.equal(feed.count(), 6);
  assert.equal(app.rpc('updates.configure', {confirmed:true, enabled:true, channel:'rc', mode:'signed'}).ok, false);
  await app.run();
  assert.equal(feed.count(), 6);
  mock.busy = false;
  await app.run();
  assert.equal(feed.count(), 7);
  assert.equal(app.view().status, 'updated');
  assert.deepEqual(mock.moves, ['remove',next]);
  assert.equal(JSON.parse(readFileSync(join(files,'package.json'))).version,old);
  await app.dispose();
  const second = start();
  await second.run();
  assert.equal(second.view().status, 'current');
  assert.deepEqual(mock.moves, ['remove',next]);
});

test('普通更新拒绝开发链接、覆盖配置、本地改动及等待期间被替换的同版本附件', async t => {
  for (const reason of ['link','override','edited','extra','replaced','after-check']) {
    const { start, mock, release, files, feed } = nativeLab(t);
    if (reason === 'link') mock.row.source = 'link:' + files;
    if (reason === 'override') mock.row.overrides = ['patch'];
    if (reason === 'edited') writeFileSync(join(files,'lib/index.js'),'edits');
    if (reason === 'extra') writeFileSync(join(files,'uncommitted'),'edits');
    const app = start();
    mock.busy = true;
    await app.run();
    if (['link','override'].includes(reason)) assert.equal(feed.count(), 0);
    if (['after-check','replaced'].includes(reason)) {
      assert.equal(app.view().status,'pending');
      if (reason === 'replaced') release.assets[1].id += 10;
      else writeFileSync(join(files,'lib/index.js'),'edits');
      mock.busy = false;
      await app.run();
    }
    assert.ok(['blocked','failed'].includes(app.view().status));
    assert.deepEqual(mock.moves,[]);
    await app.dispose();
  }
});

test('普通更新回执丢失时从验过的快照恢复，旧下载已删除也能回滚，隔离失败版本', async t => {
  const { start, mock } = nativeLab(t);
  mock.onInstall = version => { if (version === next) throw new Error('reply lost'); };
  const app = start();
  await app.run();
  assert.equal(app.view().status,'rolled-back');
  assert.deepEqual(mock.moves,['remove',next,'remove',old]);
  await app.run();
  assert.equal(app.view().status,'blocked');
  assert.equal(mock.moves.length,4);
});

test('普通版首次接入遇到 GitHub 限流，重启后不抢跑也不接管其他策略日志', async t => {
  const { open, mock, policy, feed } = nativeLab(t);
  const app = open(async () => new Response('',{status:403,headers:{'x-ratelimit-remaining':'0','retry-after':'120'}}));
  await app.run();
  assert.equal(app.view().status,'limited');
  await app.dispose();
  const other = { ...policy, mode:'signed', keys:mockReleases().keys, initial:{sha256:'a'.repeat(64)} };
  assert.throws(()=>acquire(other));
  const second = open(feed.request);
  await second.run();
  assert.equal(second.view().status,'limited');
  assert.equal(feed.count(),0);
  assert.deepEqual(mock.moves,[]);
});

for (const kind of ['running','stopping','unowned','missing','throws','async','invalid','freeze','removed','install-wait']) {
  test('后台作业未知或在途时保留候选并安全重试 ' + kind, async t => {
    const { open, mock } = lab(t);
    const app = open();
    const owner = 'worker';
    mock.agents = ['lead', owner].map(id => ({ id, status: 'idle', inbox: { nextStep: [], nextTurn: [] } }));
    const live = () => { mock.jobs = { list: id => id === owner ?
      [{ id: 'private', owner, status: kind === 'stopping' ? kind : 'running' }] : [] }; };
    if (kind === 'unowned') {
      mock.agents = [];
      mock.jobs.list = () => [{ id: 'private', status: 'running' }];
    } else if (kind === 'throws') mock.jobs.list = () => { throw Error('private'); };
    else if (kind === 'missing') mock.jobs = undefined;
    else if (kind === 'async') mock.jobs.list = async () => { throw Error('private'); };
    else if (kind === 'invalid') mock.jobs.list = () => [{ id: 'private', status: 'unknown' }];
    else if (kind === 'removed') mock.onRemove = live;
    else if (kind === 'freeze' || kind === 'install-wait') mock.onList = () => {
      if (app.view().status === 'applying' && (!!mock.row === (kind === 'freeze'))) live();
    };
    else live();
    await app.run();
    assert.equal(app.view().status, 'pending');
    assert.equal(app.view().waitingFor, ['missing','async','throws','invalid'].includes(kind) ? 'unknown' : 'jobs');
    assert.equal(app.view().target, next);
    assert.equal(mock.row.version, old);
    assert.deepEqual(mock.moves, ['removed','install-wait'].includes(kind) ? ['remove', old] : []);
    assert.ok(!JSON.stringify(app.view()).includes('private'));
    mock.onRemove = mock.onList = undefined;
    mock.jobs = { list: () => [{ id: 'done', status: 'completed' }] };
    await app.run();
    assert.equal(app.view().status, 'updated');
  });
}

test('启动和 24h 定时器、并发合并、待机后离线安装、重启后恢复已接受版本', async t => {
  const { open, feed, mock, policy } = lab(t);
  mock.agents = [{ status: 'idle', inbox: { nextStep: [], nextTurn: ['message'] } }];
  const app = open();
  assert.throws(() => acquire(policy));
  assert.equal([...mock.clock.values()][0], 5000);
  const first = [...mock.clock.keys()][0]();
  assert.equal(app.run(), first);
  await first;
  assert.equal(app.view().status, 'pending');
  assert.equal([...mock.clock.values()][0], 60_000);
  mock.agents = [];
  mock.busy = true;
  await app.run();
  assert.equal(mock.moves.length, 0);
  mock.busy = false;
  await app.run();
  assert.equal(app.view().status, 'updated');
  assert.equal(feed.count(), 3);
  assert.deepEqual(mock.moves, ['remove', next]);
  assert.equal([...mock.clock.values()][0], 86_400_000);
  await app.dispose();
  const restarted = open();
  await restarted.run();
  assert.equal(restarted.view().current, next);
  assert.equal(restarted.view().status, 'current');
  assert.equal(mock.moves.length, 2);
});

test('仅接受本机显式操作，停用和换渠道作废待安装包且跨重启保存', async t => {
  const { open, mock, feed } = lab(t);
  mock.busy = true;
  const app = open();
  const configure = { enabled: false, channel: 'stable', confirmed: true };
  assert.equal(app.rpc('updates.configure', { ...configure, path: 'x' }).ok, false);
  assert.equal(app.rpc('updates.check', {}).ok, false);
  const response = await mock.route.fetch(new Request('http://evil.test/', { method: 'POST', headers: { Host: 'evil.test' } }));
  assert.equal(response.status, 403);
  assert.equal(feed.count(), 0);
  await app.run();
  assert.equal(app.view().target, next);
  assert.equal(app.rpc('updates.configure', configure).target, null);
  await app.dispose();
  const second = open();
  assert.equal(second.view().status, 'disabled');
  assert.equal(second.rpc('updates.check', { confirmed: true }).ok, false);
  assert.equal(mock.clock.size, 0);
  second.rpc('updates.configure', { ...configure, enabled: true });
  await second.run();
  assert.equal(second.view().status, 'current');
  assert.equal(mock.moves.length, 0);
});

for (const failure of ['ack', 'health']) test('失败自动回滚并隔离故障摘要 ' + failure, async t => {
  const { open, mock, ctx, events } = lab(t);
  const app = open();
  const guards = [];
  mock.onRemove = async () => {
    let frozen = false;
    ctx.emit('tiangong-dsh/update-freeze', () => { frozen = true; });
    guards.push([frozen, (await events.get('tools/pre-execute')({}, () => ({ kind: 'allow' }))).kind]);
  };
  if (failure === 'ack') mock.onInstall = v => { if (v === next) throw new Error('dropped'); };
  else mock.unhealthy = next;
  await app.run();
  assert.equal(app.view().status, 'rolled-back');
  assert.deepEqual(mock.moves, ['remove', next, 'remove', old]);
  assert.deepEqual(guards, [[true,'deny'], [true,'deny']]);
  await app.run();
  assert.equal(app.view().status, 'blocked');
  assert.equal(mock.moves.length, 4);
  assert.equal(mock.row.version, old);
});

test('切换中断后从持久日志恢复旧包，恢复完成前不联网', async t => {
  const { open, mock, policy, feed } = lab(t);
  const bytes = archive(next), envelope = feed.publish(next, bytes);
  const store = acquire(policy);
  const pending = stage(policy, { envelope, bytes }, { channel: 'rc', current: old });
  store.save({ ...store.state, pending, switching: true });
  store.close();
  mock.row = null;
  mock.jobs = undefined; // A missing main bundle still needs restoration during native service startup.
  const app = open();
  assert.equal(app.view().status, 'recovery');
  await app.run();
  assert.equal(app.view().status, 'rolled-back');
  assert.deepEqual(mock.moves, [old]);
  assert.equal(feed.count(), 0);
});

for (const change of ['local', 'candidate', 'replacement', 'install-script', 'wrong-version']) {
  test('拒绝危险变更 ' + change, async t => {
    const { open, policy, mock, feed, row, dir } = lab(t);
    const app = open();
    if (change === 'local') writeFileSync(join(policy.initial.path, 'uncommitted'), 'local');
    if (change === 'replacement') mock.row = row(dir, old);
    if (change === 'install-script') feed.publish(next, archive(next, { scripts: { postinstall: 'evil' } }));
    if (change === 'wrong-version') feed.publish(next, archive(old));
    if (change === 'candidate') {
      mock.busy = true;
      await app.run();
      const slot = readdirSync(policy.root).find(name => name.startsWith('slot-'));
      writeFileSync(join(policy.root, slot, 'plugin/lib/index.js'), 'tampered');
      mock.busy = false;
    }
    await app.run();
    assert.ok(['failed','blocked'].includes(app.view().status));
    assert.equal(mock.moves.length, 0);
    assert.ok(!JSON.stringify(app.view()).includes(dir));
  });
}

test('重启发现用户另装了插件，绝不代为移除或覆盖', async t => {
  const { open, mock, policy, dir, feed, row } = lab(t);
  const bytes = archive(next), envelope = feed.publish(next, bytes);
  const store = acquire(policy);
  const pending = stage(policy, { envelope, bytes }, { channel: 'rc', current: old });
  store.save({ ...store.state, pending, switching: true });
  store.close();
  mock.row = row(dir, next);
  const app = open();
  await app.run();
  assert.equal(app.view().status, 'recovery');
  assert.equal(mock.moves.length, 0);
  assert.equal(snapshot(policy, null).version, old);
});

test('跨更新事务返回的旧工具批准失效，回滚后也不能复用', async t => {
  for (const rollback of [false, true]) {
    const { open, events, mock } = lab(t);
    const app = open();
    if (rollback) mock.unhealthy = next;
    const deferred = Promise.withResolvers();
    const gate = events.get('tools/pre-execute');
    const stale = gate({}, () => deferred.promise);
    await app.run();
    assert.equal(app.view().status, rollback ? 'rolled-back' : 'updated');
    deferred.resolve({kind:'allow'});
    assert.equal((await stale).kind, 'deny');
    assert.equal((await gate({}, () => ({kind:'allow'}))).kind,'allow');
    await app.dispose();
  }
});

test('卸载中断网络请求，释放定时器、路由、监听器和锁', async t => {
  const { open, mock, events } = lab(t);
  const started = Promise.withResolvers();
  const app = open(async () => { started.resolve(); return new Promise(() => {}); });
  app.run();
  await started.promise;
  await app.dispose();
  assert.equal(mock.route, null);
  assert.equal(events.size, 0);
  assert.equal(mock.moves.length, 0);
  assert.equal(mock.clock.size, 0);
  await open().dispose();
});

test('外部双签组装核对精确字节，拒绝复用签名与改包', t => {
  const { dir, feed } = lab(t);
  const bytes = archive(next), signed = feed.publish(next, bytes);
  const file = join(dir, signed.statement.asset);
  writeFileSync(file, bytes);
  const { issuedAt, expiresAt } = signed.statement;
  const data = JSON.stringify(prepare(file, sha(bytes), issuedAt, expiresAt));
  const check = (s, signature) => assemble(file, s, feed.keys, signed.issuer, signature);
  assert.equal(JSON.stringify(check(data, signed.approver)), JSON.stringify(signed));
  assert.throws(() => check(data, signed.issuer));
  assert.throws(() => check(data + '\n', signed.approver));
  writeFileSync(file, archive(old));
  assert.throws(() => check(data, signed.approver));
});

test('发行前按控制器策略核验实物附件，拒绝错包、错渠道、错钥及缺签', t => {
  const { dir, feed } = lab(t);
  const bytes = archive(next), signed = feed.publish(next, bytes);
  const pkg = join(dir, signed.statement.asset), file = join(dir, 'tiangong-update.json');
  writeFileSync(pkg, bytes);
  writeFileSync(file, JSON.stringify(signed));
  const verify = (keys=feed.keys, channel='rc', approved=sha(bytes)) =>
    verifyDelivery(pkg, approved, file, keys, old, channel);
  assert.deepEqual(verify(), {verified:true,scope:'offline-update',channel:'rc',current:old,
    version:next,artifact:sha(bytes),expiresAt:signed.statement.expiresAt,release:false});
  const keysFile=join(dir,'public.json');
  writeFileSync(keysFile,JSON.stringify(feed.keys));
  const contents=readdirSync(dir);
  const cli=channel=>spawnSync(process.execPath,[
    fileURLToPath(new URL('../scripts/prepare-update.mjs',import.meta.url)),
    'verify',pkg,sha(bytes),file,keysFile,old,channel,
  ],{cwd:dir,windowsHide:true,encoding:'utf8'});
  const ok=cli('rc'),invalid=cli('stable');
  assert.equal(ok.status,0);
  assert.deepEqual(JSON.parse(ok.stdout),verify());
  assert.equal(invalid.status,1);
  assert.equal(invalid.stdout,'');
  assert.deepEqual(readdirSync(dir),contents);
  assert.throws(() => verify(mockReleases().keys));
  assert.throws(() => verify(feed.keys, 'stable'));
  assert.throws(() => verify(feed.keys, 'rc', sha(archive(old))));
  assert.throws(() => verifyDelivery(pkg,sha(bytes),file,feed.keys,next,'rc'));
  writeFileSync(file, JSON.stringify({...signed,approver:undefined}));
  assert.throws(() => verify());
  writeFileSync(file, JSON.stringify(signed));
  writeFileSync(pkg, archive(old));
  assert.throws(() => verify());
});

test('构建独立 Cordis 控制器，拒绝相同公钥、重复构建和未受管初始目录', async t => {
  const { dir, policy } = lab(t);
  const file = join(dir, 'policy.json'), output = join(dir, 'controller');
  writeFileSync(file, JSON.stringify({ ...policy, keys: { ...policy.keys, approver: policy.keys.issuer } }));
  await assert.rejects(buildController(file, output));
  writeFileSync(file, JSON.stringify(policy));
  await buildController(file, output);
  assert.equal(JSON.parse(readFileSync(join(output, 'package.json'))).name, PACKAGE_NAME + '-updates');
  await assert.rejects(buildController(file, output));
  writeFileSync(join(policy.initial.path, 'git-change.txt'), 'local');
  await assert.rejects(buildController(file, join(dir, 'other')));
});

test('等待空闲期间声明过期，不得继续切换。相同内容不重复解包', async t => {
  const { mock, open, policy, feed } = lab(t);
  const app = open();
  const bytes = archive(next);
  const { statement } = feed.publish(next, bytes);
  mock.busy = true;
  await app.run();
  app.rpc('updates.configure', { channel: 'rc', enabled: true, confirmed: true });
  await app.run();
  assert.equal(readdirSync(policy.root).filter(n => n.startsWith('slot-')).length, 1);
  mock.busy = false;
  t.mock.method(Date, 'now', () => statement.expiresAt);
  await app.run();
  assert.equal(app.view().status, 'failed');
  assert.equal(app.view().target, null);
  assert.equal(mock.moves.length, 0);
});

test('GitHub 限流遵守两个等待时间，手动检查或重启不能绕过，恢复后自动检查', async t => {
  const { mock, open } = lab(t);
  let now = 1_800_000_000_000, requests = 0;
  t.mock.method(Date, 'now', () => now);
  const request = async () => ++requests > 1 ? Response.json([]) : new Response('', {
    status: 403, headers: { 'retry-after': '90', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000180' },
  });
  const first = open(request);
  await first.run();
  assert.equal(first.view().status, 'limited');
  assert.equal([...mock.clock.values()][0], 181000);
  await first.dispose();
  const second = open(request);
  assert.equal(second.rpc('updates.check', { confirmed: true }).status, 'limited');
  assert.equal(requests, 1);
  now += 181000;
  await [...mock.clock.keys()][0]();
  assert.equal(requests, 2);
  assert.equal(second.view().status, 'current');
  assert.equal(mock.moves.length, 0);
});
