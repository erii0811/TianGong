/**
 * 非 UTF 编码按字节复现，避免夹具本身被编辑器转码。
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getResidentRuleStatus, requestResidentRuleChange } from '../src/core/resident-rule-link.mjs';
import { decodeTextFile, encodeText } from '../src/core/text-file-encoding.mjs';

const ambiguous = [
  ['Big5', '23232320342e3420aa76b27a', /Big5/], // ### 4.4 治理
  ['EUC-KR', '2320c0fcbfaa20b1d4c4a20d0a2d20c7d7bbf320c7d1b1b9beeeb7ce20b4e4baafc7d5b4cfb4d90d0a', /EUC-KR/],
  ['西欧 Latin-1', '2320526567656c6e0d0a2d20dc6265727072fc666520646965204772f6df650d0a', /Latin-1/],
  ['纯汉字 Shift-JIS', '8fee95f18f88979d8b5a8f708ed28e8e8cb1', /Shift-JIS/] // 情報処理技術者試験
];

for (const [name, bytes, hint] of ambiguous) {
  test(`SB-10 常驻规则遇到 ${name} 歧义时不写入、不排队`, (t) => {
    const root = mkdtempSync(join(tmpdir(), 'tg-ambiguous-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const opts = { configRoot: join(root, 'config'), dataDir: join(root, 'data'), appDataDir: join(root, 'ag') };
    mkdirSync(opts.configRoot);
    const file = join(opts.configRoot, 'AGENTS.md');
    const before = Buffer.from(bytes, 'hex');
    writeFileSync(file, before);
    const result = requestResidentRuleChange('connect', { ...opts, mode: 'now' });
    assert.equal(result.ok, false);
    assert.equal(result.result.code, 'RULES_ENCODING_UNSUPPORTED');
    assert.equal(result.result.reason, 'ambiguous_encoding');
    const queued = requestResidentRuleChange('connect', { ...opts, cacheStateFn: () => ({ cold: false, reason: 'running' }) });
    assert.equal(queued.queued, false);
    const state = getResidentRuleStatus(opts);
    assert.equal(state.pending, null);
    assert.match(state.rulesFileEncoding, hint);
    assert.deepEqual(readFileSync(file), before);
  });
}

test('SB-10 普通 GBK 表格、短文与标题仍按原编码识别', () => {
  for (const s of ['| 名称 | 说明 |', '注意：', '测试', '| 改动 | 缓存敏感 | 处理 |', '本期触及两类：', '# 全局约定\r\n- 全程中文沟通与汇报\r\n']) {
    const decoded = decodeTextFile(encodeText(s, 'gbk'));
    assert.equal(decoded.encoding, 'gbk', s);
    assert.equal(decoded.text, s);
  }
});

test('SB-06 宿主规则遇到硬链接时保留原文和链接关系', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tg-rule-link-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opts = { configRoot: join(root, 'config'), dataDir: join(root, 'data'), appDataDir: join(root, 'ag') };
  mkdirSync(opts.configRoot);
  const file = join(opts.configRoot, 'AGENTS.md');
  writeFileSync(file, '旧规则\n');
  linkSync(file, join(root, 'shared.md'));
  const result = requestResidentRuleChange('connect', { ...opts, mode: 'now' });
  assert.equal(result.result.code, 'RULES_LINK_UNSUPPORTED');
  assert.equal(lstatSync(file).nlink, 2);
  assert.equal(readFileSync(file, 'utf8'), '旧规则\n');
});
