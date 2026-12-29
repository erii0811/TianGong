/** 用本次构建、具名测试和两次隔离宿主的回执逐条核验继承矩阵。 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = file => readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
const sizes = { U: 16, M: 16, A: 22, Q: 20, D: 10, P: 10, X: 12 };

export function fingerprint(rootPath = root) {
  const root = rootPath;
  const hash = createHash('sha256');
  const fixed = ['package.json', 'cordis.patch.yml', 'docs/INHERITANCE.md', 'docs/ACCEPTANCE-106.md',
    'lib/index.js', 'lib/client.js'];
  for (const dir of ['src', 'test', 'scripts', 'locale']) {
    for (const item of readdirSync(join(root, dir), { recursive: true, withFileTypes: true })) {
      if (item.isFile() && (item.name === 'SKILL.md' || /\.(?:m?js|json|ps1)$/.test(item.name)))
          fixed.push(relative(root,join(item.parentPath, item.name)).replaceAll('\\', '/'));
    }
  }
  for (const name of fixed.sort()) hash.update(name).update('\0').update(readFileSync(join(root, name))).update('\0');
  return hash.digest('hex');
}

function table(file, length) {
  const rows = new Map();
  for (const line of read(join(root, 'docs', file)).split('\n')) {
    if (!/^\| [A-Z]\d+ \|/.test(line)) continue;
    const cells = line.split('|').slice(1, -1).map(s => s.trim());
    const id = cells.shift();
    assert.equal(cells.length, length, id);
    assert.ok(!rows.has(id), '重复编号 ' + id);
    rows.set(id, cells);
  }
  return rows;
}

export function evidenceRows() {
  const basis = table('INHERITANCE.md', 4);
  const rows = table('ACCEPTANCE-106.md', 3);
  const ids = Object.entries(sizes).flatMap(([key,n]) =>
    Array.from({ length: n }, (_, i) => key + String(i + 1).padStart(2, '0')));
  assert.deepEqual([...basis.keys()], ids);
  assert.deepEqual([...rows.keys()], ids);
  for (const [id, [status, scope, cases]] of rows) {
    assert.deepEqual(basis.get(id).slice(2), [status, scope], id + ' 范围已改变');
    assert.ok(scope && ['契约', '实机', '实录', '替代', '受限', '后续', '可选'].includes(status), id);
    assert.ok(cases.split('<br>').every(s => /^\x60[^\x60]{8,}\x60$/.test(s)), id + ' 缺少具名回归');
  }
  return rows;
}

export function checkTests(log, rows) {
  const suites = new Set([...log.matchAll(/^\s*▶ (.+)$/gm)].map(m => m[1]));
  const names = [...log.matchAll(/^\s*✔ (.+?) \([\d.]+ms\)$/gm)].map(m => m[1]);
  const count = key => {
    const hits = [...log.matchAll(new RegExp('^ℹ ' + key + ' (\\d+)$', 'gm'))];
    assert.equal(hits.length, 1, key);
    return Number(hits[0][1]);
  };
  const passed = count('pass');
  assert.equal(passed, count('tests'));
  for (const key of ['fail', 'cancelled', 'skipped', 'todo']) assert.equal(count(key), 0);
  assert.equal(suites.size, count('suites'));
  assert.equal(names.length, passed + suites.size);
  const leaves = names.filter(name => !suites.has(name));
  assert.equal(leaves.length, passed);
  assert.match(log, /\[verify:upstream\] OK: 14 /);
  assert.match(log, /\[verify:package\] OK:/);
  const counts = {};
  const used = new Set();
  for (const [id, [type, , cases]] of rows) {
    for (const label of cases.split('<br>')) {
      const results = leaves.filter(name => name.startsWith(label.slice(1, -1)));
      assert.equal(results.length, 1, id + ' 缺失或不唯一 ' + label);
      used.add(results[0]);
    }
    counts[type] = (counts[type] ?? 0) + 1;
  }
  return { rows: rows.size, counts, passed, linkedTests: used.size };
}

export function validateHost(log, signature, previous) {
  const result = log.split('\n').filter(s => s.startsWith('{"')).map(s => JSON.parse(s));
  const one = key => {
    const matches = result.filter(x => Object.hasOwn(x, key));
    assert.equal(matches.length, 1, key + ' 需要唯一回执');
    return matches[0];
  };
  const receipt = one('status');
  const usage = one('hot');
  const checkpoint = one('checkpoint');
  const run = one('execution').execution;
  const ui = one('browser').browser;
  if (previous?.profile) assert.equal(receipt.profile, previous.profile, '重启使用了不同阶段的配置');
  const advanced = /^tgstage[567]$/.test(receipt.profile);
  if (advanced) {
    assert.deepEqual(run.team, { enabled:true, spawn:true, model:'tg-test/offline' });
    delete run.team;
    assert.deepEqual(one('child'), { child:'returned', native:true, tokenSample:30 });
    assert.deepEqual(one('readFixture'), { readFixture:true, postDispatchTest:true });
    const done = one('nativeComplete');
    assert.equal(done.nativeComplete,true);
    assert.equal(done.taskId,'entry-' + checkpoint.checkpoint.slice(0,8));
    assert.ok(done.epoch > 0 && receipt.calls.includes('engineering.coordinate'));
    if (/^tgstage[67]$/.test(receipt.profile)) {
      assert.deepEqual(one('paused'),{paused:true, reassigned:true, sameTask:true});
      assert.deepEqual(one('resourceUI'),{resourceUI:true,checkpointUI:Boolean(previous)});
      const {resources} = one('resources');
      assert.ok(resources.memory.rss > 0 && resources.scopes === 1);
      assert.deepEqual(resources.local, {nodes:2,edges:[['fixture.test.mjs','fixture.js']],limited:false});
    }
    if (receipt.profile === 'tgstage7') {
      const facts=one('evidenceProbe').evidenceProbe;
      assert.ok(facts.persistence && facts.child && facts.paired && facts.meta && facts.numbered && !facts.directLogged);
      assert.equal(one('rootResumed').identityMatched,true);
      if (previous) assert.equal(one('rootResumed').rootResumed,true);
      assert.deepEqual(one('proof').proof,{review:'verdict',read:1,test:'test-call',eligible:false,release:false});
      assert.deepEqual(one('skillProbe').skillProbe,{available:true,mounted:true,clean:true});
      const handoff=one('handoff').handoff;
      assert.ok(handoff.accepted===0 && handoff.localOnly===1 && handoff.unfinished===1 && handoff.inventory!=='unknown');
      assert.deepEqual(result.filter(x=>x.projectControl).map(x=>[x.projectControl,x.phase]),
        [['freeze','paused'],['restore','running'],['finish','closed'],['reopen','ready']]);
      const ui = one('dispatchUI').dispatchUI;
      assert.deepEqual(ui,{task:done.taskId,errors:[]});
      for (const group of [run.comparison.single, run.comparison.team]) {
        assert.deepEqual(group.tools,['read']);
        assert.equal(group.result,'TG_OFFLINE_OK');
        assert.equal(group.requests,2);
        assert.equal(group.tokens,30);
        assert.ok(group.elapsedMs > 0 && group.success === true);
      }
      const enhanced = one('enhanced').enhanced;
      assert.ok(enhanced.elapsedMs > 0 && enhanced.success === true);
      assert.deepEqual(enhanced.observation, { tools:['read'], requests:2, tokens:30, result:'TG_OFFLINE_OK', success:true });
      assert.deepEqual([enhanced.tools,enhanced.requests,enhanced.tokens],[1,2,30]);
      delete run.comparison;
    }
    assert.equal(usage.hot.fallbackSessions,1010);
    assert.ok(usage.allTokens >= usage.tokens + 30);
  }
  assert.deepEqual(run, { created: true, protocol: true, decision: 'deny', success: true, exit: 0, foreground: true, summary: true });
  assert.deepEqual(ui.errors, []);
  assert.equal(ui.tabs, 7);
  assert.equal(ui.indexHit, true);
  assert.equal(usage.cold.cacheErrors, 0);
  assert.equal(usage.hot.cacheErrors, 0);
  assert.equal(usage.hot.cacheSource, 'sessionProjectionCache');
  assert.match(checkpoint.checkpoint, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
  assert.ok(Number.isSafeInteger(checkpoint.revision) && checkpoint.revision > 0);
  assert.equal(receipt?.signature, signature, '宿主源码或构建已变化');
  if (!advanced) assert.equal(receipt.profile, 'tgstage4');
  assert.equal(receipt.search, 'active');
  assert.equal(receipt.status.storageBackend, 'storageDomain');
  assert.equal(receipt.status.ready, true);
  assert.equal(receipt.status.readOnly, false);
  assert.equal(receipt.status.projectionVersion, 3);
  assert.equal(usage?.hot.cacheMisses, 0);
  assert.equal(usage?.tokens, 15150);
  assert.ok(usage.hot.cacheHits >= 1010);
  assert.ok(checkpoint?.checkpoint);
  for (const method of ['memory.save', 'memory.forget', 'guards.auditList', 'guards.auditClear', 'guards.silenceSet',
    'engineering.prepare', 'engineering.verify', 'review.propose', 'review.decide', 'usage.search', 'usage.overview']) {
    assert.ok(receipt.calls.includes(method), method);
  }
  if (previous) {
    const restored = one('restored');
    assert.ok(Number.isSafeInteger(restored.revision) && restored.revision > 0);
    assert.ok(checkpoint.revision > restored.revision);
    assert.equal(restored?.from, previous.checkpoint);
    assert.equal(restored.revision, previous.revision);
    assert.equal(restored.restored, true);
    assert.notEqual(checkpoint.checkpoint, previous.checkpoint);
    assert.equal(receipt.linkedReview, true);
  } else assert.ok(!result.some(x => x.restored));
  return advanced ? { ...checkpoint, profile: receipt.profile } : checkpoint;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  assert.equal(process.argv.length, 5, '请传入完整检查日志、首次实机日志和重启实机日志');
  const [checks, first, second] = process.argv.slice(2).map(read);
  const signature = fingerprint();
  assert.ok(checks.includes('[matrix] ' + signature), '测试与当前版本不一致');
  const report = checkTests(checks, evidenceRows());
  const initial = validateHost(first, signature);
  assert.equal(initial.profile, 'tgstage7', '最终验收只接受 tgstage7 的完整对照');
  const final = validateHost(second, signature, initial);
  console.log(JSON.stringify({ ...report, profile: final.profile, signature, revisions: [initial.revision, final.revision] }));
}
