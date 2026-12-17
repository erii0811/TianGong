import './helpers/isolate-tiangong-home.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../scripts/replay-evolution-labels.mjs', import.meta.url));
const userId = 'u' + '1'.repeat(18);
const otherId = 'u' + '2'.repeat(18);
const closeId = 'c' + '1'.repeat(18);
const user = { id: userId, text: '记一下，以后都先检查版本', isFollowUp: true };
const closing = { id: closeId, text: '状态：BLOCKED，缺少硬件。', isClosing: true };
const canary = 'private-test-value-not-for-output';

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-feedback-replay-'));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  function save(name, object) {
    const path = join(root, name + '.json');
    writeFileSync(path, JSON.stringify(object));
    return path;
  }
  function replay(args, status = 0) {
    const result = spawnSync(process.execPath, [script, ...args], {
      cwd: root, encoding: 'utf8', windowsHide: true,
      env: {
        ...process.env, HOME: root, USERPROFILE: root, TIANGONG_HOME: join(root, 'home'),
        PLUGIN_DATA: join(root, 'data'), CLAUDE_CONFIG_DIR: join(root, 'absent-claude')
      }
    });
    assert.equal(result.status, status, result.stderr);
    const output = result.stdout + result.stderr;
    assert.equal(output.includes(canary), false);
    assert.equal(output.includes(root), false);
    if (status) {
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /回放失败/);
      return;
    }
    return JSON.parse(result.stdout);
  }
  return { replay, save };
}

test('样本池预测只返回匿名编号，按消息保留多标签和新旧差异', (t) => {
  const { replay, save } = setup(t);
  const corpus = {
    users: [
      { ...user, before: { corrections: [], intents: true } },
      { id: otherId, text: '先别动，你还是没有给结果。' + canary, isFollowUp: true,
        before: { corrections: ['still_wrong'], intents: false } }
    ],
    closings: [{ ...closing, before: { degrade: false } }]
  };
  const args = ['--corpus', save('pool', corpus)];
  assert.deepEqual(replay(args), { corrections: [otherId], intents: [userId], degrade: [closeId] });
  const comparison = replay([...args, '--diff']);
  assert.deepEqual(comparison.corrections.changes, [{
    id: otherId, before: ['still_wrong'], after: ['missing_conclusion', 'acted_before_answer', 'still_wrong']
  }]);
  assert.deepEqual(comparison.intents.changes, []);
  assert.equal(comparison.degrade.changes[0].after, 'missing_device');
});

test('人工标签独立于旧判定；按消息计算召回、误报占命中比和负例误报率并列出分类差异', (t) => {
  const { replay, save } = setup(t);
  const row = { ...user, label: true, before: false, reason: canary };
  const corrections = [
    { ...row, before: [], text: '你先别改，改回去。', category: 'misunderstood' },
    { ...row, id: otherId, before: ['verification_doubt'], text: '继续核对', category: 'verification_doubt' }
  ];
  const intents = [{ ...row, label: false }, { ...row, label: false, text: '先检查质量', id: otherId }];
  const result = replay([
    '--corrections', save('feedback', corrections),
    '--intents', save('requests', intents),
    '--degrade', save('end', [{ ...closing, label: true, reason: canary, category: 'missing_device', before: false }])
  ]);
  assert.deepEqual(result.corrections.after, {
    tp: 1, fp: 0, fn: 1, tn: 0, recall: 0.5, falseDiscoveryRate: 0, falsePositiveRate: null
  });
  assert.deepEqual(result.corrections.falseNegatives, [otherId]);
  assert.equal(result.corrections.categoryDifferences[0].id, userId);
  assert.deepEqual(result.intents.falsePositives, [userId]);
  assert.equal(result.intents.after.falseDiscoveryRate, 1);
  assert.equal(result.intents.after.falsePositiveRate, 0.5);
  assert.equal(result.intents.after.recall, null);
  assert.equal(result.degrade.before.recall, 0);
  assert.equal(result.degrade.after.recall, 1);
});

test('没有指定路径、缺少理由、编号重复或非匿名、类别异常时拒绝报告结果', (t) => {
  const { replay, save } = setup(t);
  const row = { ...user, before: [], label: false, reason: canary };
  const rest = [
    '--intents', save('intent', [{ ...row, before: false }]),
    '--degrade', save('closing', [{ ...closing, before: false, label: true, reason: canary }])
  ];
  replay([], 1);
  for (const rows of [[{ ...row, reason: '' }], [row, row], [{ ...row, id: canary }], [{ ...row, before: [canary] }]]) {
    replay(['--corrections', save('invalid', rows), ...rest], 1);
  }
});
