/** 无 BOM 的短标题在 GBK 与 EUC-KR 的重叠区内，不能靠同一解码器回读来认定写入安全。 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeTextFile, encodeText } from '../src/core/text-file-encoding.mjs';
import { addProjectClaudeMdReference } from '../src/core/project-rule-hints.mjs';
import {
  getHostUserRulesPath, getResidentRuleStatus, getTiangongRulesPath,
  processPendingResidentRuleChange, requestResidentRuleChange
} from '../src/core/resident-rule-link.mjs';

const kr = new TextDecoder('euc-kr', { fatal: true });
const zh = new TextDecoder('gbk', { fatal: true });
const syllables = new Map();
for (let lead = 0xb0; lead <= 0xc8; lead++) {
  for (let trail = 0xa1; trail <= 0xfe; trail++) {
    const pair = Buffer.from([lead, trail]);
    syllables.set(kr.decode(pair), pair);
  }
}

function eucKr(text) {
  const bytes = Buffer.concat(Array.from(text, ch => ch.charCodeAt(0) < 128 ? Buffer.from(ch) : syllables.get(ch)));
  assert.equal(kr.decode(bytes), text);
  assert.deepEqual(encodeText(zh.decode(bytes), 'gbk'), bytes);
  return bytes;
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'tg-enc-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const opts = {
    configRoot: join(root, 'host'), tiangongHome: join(root, 'tg'), appDataDir: join(root, 'ag'),
    dataDir: join(root, 'data'), mode: 'now'
  };
  mkdirSync(opts.configRoot);
  return { root, opts, rules: getHostUserRulesPath(opts), global: getTiangongRulesPath(opts) };
}

const warm = () => ({ cold: false, reason: 'running' });

test('W1R5-14 未收录的音节与偶合的中文词组不能单独决定编码', () => {
  for (const prefix of ['롤백', '깃헙', '밑줄', '충돌', '핫픽스']) {
    for (const suffix of ['도구', '코드', '모범사례', '제목', '변경', '절차']) {
      const text = '## ' + prefix + suffix + '\r\n';
      assert.deepEqual(decodeTextFile(eucKr(text)), { ok: false, reason: 'ambiguous_encoding', hint: 'korean' }, text);
    }
  }
  for (const text of ['具清单变', '付前开关', '交付前开', '澄清决策', '归档标记']) {
    const bytes = encodeText(text, 'gbk');
    assert.match(kr.decode(bytes), /^[가-힣]+$/u, text);
    assert.equal(decodeTextFile(bytes).encoding, 'gbk', text);
  }
});

for (const title of ['핫픽스모범사례', '롤백모범사례', '롤백절차', '깃헙도구', '서버범위']) {
  test('W1R5-14 双解时保留原文件，不接入也不排队 ' + title, (t) => {
    const { opts, rules, global } = setup(t);
    for (const text of ['# ' + title + '\n', '## v3 ' + title + ' (API)\r\n', title]) {
      const bytes = eucKr(text);
      writeFileSync(rules, bytes);
      const now = requestResidentRuleChange('connect', opts);
      assert.equal(now.ok, false);
      assert.equal(now.result.code, 'RULES_ENCODING_UNSUPPORTED');
      assert.equal(now.result.reason, 'ambiguous_encoding');
      assert.match(now.result.message, /EUC-KR/);
      assert.match(now.result.message, /GBK/);
      assert.equal(requestResidentRuleChange('connect', { ...opts, mode: 'auto', cacheStateFn: warm }).queued, false);
      const status = getResidentRuleStatus(opts);
      assert.equal(status.pending, null);
      assert.equal(status.connected, false);
      assert.equal(status.encodingSupported, false);
      assert.equal(existsSync(global), false);
      assert.deepEqual(readFileSync(rules), bytes);
    }
  });
}

test('W1R5-14 冷却前用户换成双解标题时清除排队，不动新文件', (t) => {
  const { opts, rules, global } = setup(t);
  writeFileSync(rules, '# Rules\n');
  assert.equal(requestResidentRuleChange('connect', { ...opts, mode: 'auto', cacheStateFn: warm }).queued, true);
  const replacement = eucKr('# 롤백절차\n');
  writeFileSync(rules, replacement);
  const change = processPendingResidentRuleChange({ ...opts, cacheStateFn: () => ({ cold: true }) });
  assert.equal(change.result.code, 'RULES_ENCODING_UNSUPPORTED');
  assert.equal(getResidentRuleStatus(opts).pending, null);
  assert.deepEqual(readFileSync(rules), replacement);
  assert.equal(existsSync(global), false);
});

test('W1R5-14 项目规则的编码无法确认时保留原件', (t) => {
  const { opts, root } = setup(t);
  const repo = join(root, 'project');
  mkdirSync(join(repo, '.agents'), { recursive: true });
  writeFileSync(join(repo, 'CLAUDE.md'), '# Rules\n');
  const path = join(repo, '.agents', 'AGENTS.md');
  const original = eucKr('# 핫픽스모범사례');
  writeFileSync(path, original);
  const change = addProjectClaudeMdReference(repo, opts);
  assert.equal(change.code, 'RULES_ENCODING_UNSUPPORTED');
  assert.match(change.message, /EUC-KR/);
  assert.deepEqual(readFileSync(path), original);
});

test('W1R5-14 双解的 GBK 中文与同题 UTF-8 韩文仍按源编码接入并原样撤销', (t) => {
  const { opts, rules } = setup(t);
  for (const [encoding, title] of [['gbk', '个人环境笔记'], ['gbk', '技能目录'], ['utf8', '핫픽스모범사례']]) {
    const text = '# ' + title + '\r\n';
    const original = encodeText(text, encoding);
    if (encoding === 'gbk') assert.match(kr.decode(original), /^# [가-힣]+\r\n$/);
    assert.equal(decodeTextFile(original).encoding, encoding);
    writeFileSync(rules, original);
    assert.equal(requestResidentRuleChange('connect', opts).ok, true);
    const after = readFileSync(rules);
    assert.deepEqual(after.subarray(0, original.length), original);
    assert.equal(new TextDecoder(encoding, { fatal: true }).decode(after), text + getResidentRuleStatus(opts).referenceLine + '\r\n');
    assert.equal(requestResidentRuleChange('disconnect', opts).ok, true);
    assert.deepEqual(readFileSync(rules), original);
  }
});
