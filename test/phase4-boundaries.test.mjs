/** 静态分发边界只证明这些上游入口未接入，替代行为另有独立的行为断言。 */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkTests, evidenceRows, fingerprint, validateHost } from '../scripts/check-acceptance.mjs';
import { TIANGONG_STYLES_CSS } from '../src/dsh/client/styles.js';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = fileURLToPath(new URL('..', import.meta.url));
const read = path => readFileSync(join(base, path), 'utf8');
const pkg = JSON.parse(read('package.json'));
const sources = readdirSync(join(base, 'src/dsh'), { recursive: true })
  .filter(path => /\.m?js$/.test(path)).map(path => read(join('src/dsh', path)));
const registry = [read('cordis.patch.yml'), JSON.stringify(pkg), ...sources].join('\n');
for (const [id, name] of [
  ['P09', 'updater'],
  ['X01', 'flow-image'],
  ['X02', 'sculta-3d'],
  ['X03', 'host-byok'],
  ['X04', 'claude-source'],
  ['X05', 'adapters/codex-desktop'],
  ['X06', 'adapters/claude-desktop'],
  ['X07', 'cdp-bridge'],
  ['X08', 'antigravity-db'],
  ['X09', 'skill-library'],
  ['X10', 'data-relocation'],
  ['X11', 'codegraph-detect'],
  ['X12', 'resident-rules'],
]) {
  test(id + ' 分发边界未接入上游模块 ' + name, () => {
    assert.equal(new RegExp('(?:^|[^a-z0-9_-])' + name + '(?![a-z0-9_-])', 'i').test(registry), false);
    assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
    assert.equal(Object.keys(pkg.dependencies || {}).length, 0);
    assert.equal(Object.keys(pkg.optionalDependencies || {}).length, 0);
  });
}


test('继承矩阵 106 个唯一编号逐行对齐场景、边界与具名用例', () => {
  assert.equal(evidenceRows().size, 106);
  console.log('[matrix] ' + fingerprint());
});

test('天工数值样式使用表格等宽数字并保留宿主主题', () => {
  assert.match(TIANGONG_STYLES_CSS, /\.tg-dsh-tabular\s*\{[^}]*font-variant-numeric:\s*tabular-nums/);
  assert.match(TIANGONG_STYLES_CSS, /var\(--dsw-alias-/);
  assert.doesNotMatch(TIANGONG_STYLES_CSS, /:\s*#[\da-f]{3,8}\b/i);
});

test('验收缺少具名用例时不得用同名套件补足', () => {
  const log = [
    '▶ 套件标题', '  ✔ 有效断言 (0.7ms)', '✔ 套件标题 (1.1ms)',
    'ℹ tests 1', 'ℹ suites 1', 'ℹ pass 1', 'ℹ fail 0', 'ℹ cancelled 0', 'ℹ skipped 0', 'ℹ todo 0',
    '[verify:upstream] OK: 14 verified', '[verify:package] OK: demo',
  ].join('\n');
  const rows = label => new Map([['A01', ['契约', '', '\x60' + label + '\x60']]]);
  assert.equal(checkTests(log, rows('有效断言')).passed, 1);
  assert.throws(() => checkTests(log, rows('套件标题')), /缺失或不唯一/);
  assert.throws(() => checkTests(log, rows('缺少用例')), /缺失或不唯一/);
});

test('验收拒绝缺失版本、重复回执和未实际递增的宿主重启证据', () => {
  const previous = { checkpoint: 'abcdabcd-1234-4234-a456-000000000000', revision: 8 };
  const next = { checkpoint: 'abcdabcd-1234-4234-a456-000000000001', revision: 10 };
  const resume = { restored: true, from: previous.checkpoint, revision: previous.revision };
  const run = { created: true, protocol: true, decision: 'deny', success: true, exit: 0, foreground: true, summary: true };
  const usage = { cold: { cacheErrors: 0 }, hot: { cacheSource: 'sessionProjectionCache', cacheErrors: 0,
    cacheMisses: 0, cacheHits: 1010 }, tokens: 15150 };
  const receipt = { signature: 'fixture', profile: 'tgstage4', linkedReview: true, search: 'active',
    status: { storageBackend: 'storageDomain', ready: true, readOnly: false, projectionVersion: 3 },
    calls: ['memory.save', 'memory.forget', 'guards.auditList', 'guards.auditClear', 'guards.silenceSet',
      'engineering.prepare', 'engineering.verify', 'review.propose', 'review.decide', 'usage.search', 'usage.overview'] };
  const check = (...rows) => validateHost([receipt, usage, { execution: run },
    { browser: { errors: [], tabs: 7, indexHit: true } }, ...rows].map(x => JSON.stringify(x)).join('\n'), 'fixture', previous);
  assert.deepEqual(check(next, resume), next);
  previous.profile = 'tgstage7';
  assert.throws(() => check(next, resume), /重启使用了不同阶段/);
  delete previous.profile;
  assert.throws(() => check(next));
  assert.throws(() => check(next, resume, next));
  assert.throws(() => check({ ...next, revision: undefined }, resume));
  assert.throws(() => check(next, { ...resume, revision: undefined }));
  assert.throws(() => check({ ...next, revision: 8 }, resume));
});
