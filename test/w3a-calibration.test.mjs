/** 校准批准只同步设置中的单个受支持字段，绝不能借提案覆盖其他用户配置。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyInboxProposalDecision, validateProposalInput } from '../src/core/evolution-engine.mjs';
import { createInboxProposal, decideInboxProposal, listInboxProposals } from '../src/core/evolution-store.mjs';
import { loadSettings } from '../src/core/settings.mjs';

const now = Date.parse('2026-12-14T01:00:00Z');
const draft = {
  settingPath: 'dailyReview.minSubstantiveFiles', currentValue: 3, suggestedValue: 5, reason: '建议调高审查阈值'
};
const proposal = { title: '调整日常审查阈值', rationale: '核实门槛', targetKind: 'tiangong_calibration', draftPayload: draft };

function fixture(t, draftPayload = draft) {
  const dataDir = mkdtempSync(join(tmpdir(), 'tg-calibration-'));
  t.after(() => rmSync(dataDir, { recursive: true, force: true }));
  const { id: proposalId } = createInboxProposal({ ...proposal, draftPayload }, { dataDir, now });
  assert.ok(proposalId);
  const file = join(dataDir, 'settings.json');
  const decide = (decision = 'approved') => applyInboxProposalDecision({ dataDir, proposalId, decision, now: now + 100 });
  const status = () => listInboxProposals({ dataDir })[0].status;
  return { file, dataDir, proposalId, decide, status };
}

test('通过收件箱批准后真正改动单个受支持字段，保留未识别和手改设置，重发不再覆盖', t => {
  const { file, dataDir, decide, status } = fixture(t);
  const original = { future: { mode: '自选' }, modules: { quotaGuard: { dailyReview: { enabled: false }, extra: true } } };
  writeFileSync(file, JSON.stringify(original));
  assert.equal(status(), 'pending');
  assert.equal(decide().ok, true);
  assert.equal(status(), 'approved');
  assert.equal(loadSettings({ dataDir }).modules.quotaGuard.dailyReview.minSubstantiveFiles, 5);
  original.modules.quotaGuard.dailyReview.minSubstantiveFiles = 5;
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), original);
  writeFileSync(file, '{}');
  assert.equal(decide().skipped, true);
  assert.equal(readFileSync(file, 'utf8'), '{}');
});

test('当前设置已被改动或提案过期，审批拒绝并保留待审', t => {
  for (const patch of [{ currentValue: 4 }, { expiresMs: now + 50 }]) {
    const { file, decide, status } = fixture(t, { ...draft, ...patch });
    assert.equal(decide().ok, false);
    assert.equal(status(), 'pending');
    assert.equal(existsSync(file), false);
    assert.equal(decide('rejected').ok, true);
    assert.equal(status(), 'rejected');
  }
});

test('提案导入与落地均拒绝不在白名单的路径、缺原值、类型混淆和越界', t => {
  for (const patch of [
    { settingPath: 'dailyReview.enabled' }, { settingPath: '__proto__.enabled' }, { settingPath: 'constructor' },
    { settingPath: 'sculta3d.autoInjectEnabled', currentValue: true, suggestedValue: 0 },
    { currentValue: undefined }, { currentValue: '3' }, { suggestedValue: 51 }, { suggestedValue: 1.5 },
    { suggestedValue: null }, { suggestedValue: '5' }, { suggestedValue: false }
  ]) {
    const draftPayload = { ...draft, ...patch };
    assert.equal(validateProposalInput({ ...proposal, draftPayload }).ok, false);
    const { file, decide, status } = fixture(t, draftPayload);
    assert.equal(decide().ok, false);
    assert.equal(status(), 'pending');
    assert.equal(existsSync(file), false);
  }
});

test('直接标记批准不可绕开设置审批，直接驳回后不能再写', t => {
  const { file, dataDir, proposalId, decide } = fixture(t);
  assert.equal(decideInboxProposal(proposalId, 'approved', { dataDir, now }).updated, 0);
  assert.equal(decideInboxProposal(proposalId, 'rejected', { dataDir, now }).updated, 1);
  assert.equal(decide().ok, false);
  assert.equal(existsSync(file), false);
});

test('非法 UTF-8、BOM、重复键、错误容器与值、凭据、硬链接或锁路径异常均保留现场', t => {
  for (const [index, bytes] of [
    Buffer.from([0xff, 0xfe, 0x7b, 0x7d]), '\uFEFF{}', '{"k":1,"k":2}', '{"modules":[]}', '{"modules":{"quotaGuard":null}}',
    '{"modules":{"quotaGuard":{"dailyReview":{"minSubstantiveFiles":"3"}}}}', '{"password":"SynthCd6c8234!"}',
    '硬链接', '锁链接'
  ].entries()) {
    const { file, dataDir, decide, status } = fixture(t);
    const linked = typeof bytes === 'string' && bytes.endsWith('链接');
    writeFileSync(file, linked ? '{}' : bytes);
    if (bytes === '硬链接') linkSync(file, join(dataDir, 'settings.bak'));
    if (bytes === '锁链接') {
      const other = join(dataDir, 'other');
      writeFileSync(other, 'lock');
      linkSync(other, file + '.lock');
    }
    const before = readFileSync(file);
    assert.equal(decide().ok, false, '应保留异常原件，例 ' + index);
    assert.deepEqual(readFileSync(file), before);
    assert.equal(status(), 'pending');
  }
});

test('统一脱敏规则豁免的 EXAMPLE 占位符和其他未识别字段均保留', t => {
  const { file, decide } = fixture(t);
  const raw = '{"password":"ExampleSecret123456789"}';
  writeFileSync(file, raw);
  assert.equal(decide().ok, true);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).password, JSON.parse(raw).password);
});
