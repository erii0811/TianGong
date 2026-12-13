/**
 * 规则接入和开局常驻去重共用的字节、路径与引用边界。全部在临时目录运行。
 */
import './helpers/isolate-tiangong-home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeTextFile, encodeText } from '../src/core/text-file-encoding.mjs';
import { addProjectClaudeMdReference } from '../src/core/project-rule-hints.mjs';
import {
  buildReferenceLine, getHostUserRulesPath, getResidentRuleStatus, getTiangongRulesPath,
  processPendingResidentRuleChange, requestResidentRuleChange
} from '../src/core/resident-rule-link.mjs';
import { collectResidentCorpus, findResidentMemoryIds, residentPathKey } from '../src/core/resident-rules.mjs';
import {
  buildPluginContextTaxReport, estimateLocalPrefixBreakdown, getPrefixFingerprintPath, scanPrefixFingerprintsOnce
} from '../src/core/prefix-fingerprint.mjs';

const guidance = '变更数据目录之前先验证备份确实可以恢复到指定位置';
const warm = () => ({ cold: false, reason: 'running' });
const cold = () => ({ cold: true });

function setup(t, home = 'tg') {
  const base = mkdtempSync(join(tmpdir(), 'tg-host-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const opts = {
    tiangongHome: join(base, home), configRoot: join(base, 'config'), appDataDir: join(base, 'ag'),
    dataDir: join(base, 'data'), mode: 'now'
  };
  mkdirSync(opts.configRoot);
  return { base, opts, rules: getHostUserRulesPath(opts), global: getTiangongRulesPath(opts) };
}

function assertResident(opts, count = 2) {
  const corpus = collectResidentCorpus(opts);
  assert.equal(corpus.fileCount, count);
  assert.deepEqual([...findResidentMemoryIds([{ id: 1, guidance }], corpus).resident], [1]);
  return corpus;
}

for (const [title, hex] of [
  ['개발지침확인', 'b0b3b9dfc1f6c4a7c8aec0ce'],
  ['프로젝트규칙', 'c7c1b7cec1a7c6aeb1d4c4a2'],
  ['프로젝트개발지침', 'c7c1b7cec1a7c6aeb0b3b9dfc1f6c4a7'],
  ['안녕하세요', 'bec8b3e7c7cfbcbcbfe4'],
  ['프로그램', 'c7c1b7ceb1d7b7a5']
]) {
  test('W1R3-18 无空格 EUC-KR 标题拒写且不排队 ' + title, (t) => {
    const { rules, opts, global } = setup(t);
    const bytes = Buffer.from(hex, 'hex');
    assert.equal(new TextDecoder('euc-kr', { fatal: true }).decode(bytes), title);
    for (const original of [Buffer.concat([Buffer.from('# '), bytes, Buffer.from('\r\n')]), bytes]) {
      writeFileSync(rules, original);
      const connected = requestResidentRuleChange('connect', opts);
      assert.equal(connected.ok, false);
      assert.equal(connected.result.code, 'RULES_ENCODING_UNSUPPORTED');
      assert.equal(connected.result.reason, 'ambiguous_encoding');
      const queued = requestResidentRuleChange('connect', { ...opts, mode: 'auto', cacheStateFn: warm });
      assert.equal(queued.queued, false);
      assert.equal(getResidentRuleStatus(opts).pending, null);
      assert.match(getResidentRuleStatus(opts).rulesFileEncoding, /EUC-KR/);
      assert.deepEqual(readFileSync(rules), original);
      assert.equal(existsSync(global), false);
    }
  });
}

test('W1R3-18 可双解的 GBK 中文标题仍能原编码往返', (t) => {
  const { rules, opts } = setup(t);
  for (const text of ['改动缓存敏感处理', '本期触及两类：', '口令含或的带凭据漏检；', '回放工具结果。', '拦截记录', '个人环境笔记', '编程规则', '技能目录', '清单里的技能']) {
    const original = encodeText(text, 'gbk');
    writeFileSync(rules, original);
    assert.equal(requestResidentRuleChange('connect', opts).ok, true, text);
    assert.equal(decodeTextFile(readFileSync(rules)).encoding, 'gbk');
    assert.equal(requestResidentRuleChange('disconnect', opts).ok, true);
    assert.deepEqual(readFileSync(rules), original);
  }
});

test('W1R3-18 排队后变成歧义编码，冷却时拒写并清除失效请求', (t) => {
  const { opts, rules, global } = setup(t);
  writeFileSync(rules, '# rules\n');
  assert.equal(requestResidentRuleChange('connect', { ...opts, mode: 'auto', cacheStateFn: warm }).queued, true);
  const bytes = Buffer.from('2320c7c1b7cec1a7c6aeb1d4c4a20a', 'hex');
  writeFileSync(rules, bytes);
  assert.equal(processPendingResidentRuleChange({ ...opts, cacheStateFn: cold }).result.code, 'RULES_ENCODING_UNSUPPORTED');
  assert.deepEqual(readFileSync(rules), bytes);
  assert.equal(existsSync(global), false);
  assert.equal(getResidentRuleStatus(opts).pending, null);
});

for (const home of ['tool (x86)', '工具 (test (old)) 100% #1', 'tool)beta', 'tool(beta']) {
  test('W1R3-19 括号路径接入、开局去重和撤销幂等 ' + home, (t) => {
    const { opts, rules, global } = setup(t, home);
    const original = encodeText('\ufeff# 规则\r\n末行', 'utf16le');
    writeFileSync(rules, original);
    assert.equal(requestResidentRuleChange('connect', opts).result.changed, true);
    const connected = readFileSync(rules);
    assert.deepEqual(connected.subarray(0, original.length), original);
    assert.equal(getResidentRuleStatus(opts).connected, true);
    writeFileSync(global, guidance);
    assertResident(opts);
    assert.equal(requestResidentRuleChange('connect', opts).result.changed, false);
    assert.deepEqual(readFileSync(rules), connected);
    assert.equal(getResidentRuleStatus(opts).referenceCount, 1);
    assert.equal(requestResidentRuleChange('disconnect', opts).result.removedLines, 1);
    assert.equal(requestResidentRuleChange('disconnect', opts).result.changed, false);
    assert.deepEqual(readFileSync(rules), original);
  });
}

test('W1R3-19 旧版嵌套括号引用可撤销，一行多个引用及说明原样保留', (t) => {
  const { opts, rules, global } = setup(t, 'tool (dev (x86))');
  const path = global.replaceAll('\\', '/');
  const line = '@[天工常驻规则](' + path + ')';
  const inline = '参见 @[另一份](./other.md) 及 @[已接入](' + path + ')（用户注释）\r\n';
  writeFileSync(rules, inline + line + '\r\n' + line + '\r\n');
  assert.equal(requestResidentRuleChange('connect', opts).result.alreadyConnected, true);
  assert.equal(requestResidentRuleChange('disconnect', opts).result.removedLines, 2);
  assert.equal(readFileSync(rules, 'utf8'), inline);
  assert.equal(getResidentRuleStatus(opts).inlineOnly, true);
  assert.equal(requestResidentRuleChange('disconnect', opts).result.code, 'INLINE_REFERENCE');
  writeFileSync(global, guidance);
  assertResident(opts);
});

test('W1R3-19 换链后撤销不沿用原目标补换行标记', (t) => {
  const { base, opts, rules, global } = setup(t);
  const first = join(base, 'first.md'), second = join(base, 'second.md');
  writeFileSync(first, '甲');
  symlinkSync(first, rules, 'file');
  assert.equal(requestResidentRuleChange('connect', opts).ok, true);
  unlinkSync(rules);
  writeFileSync(second, '乙\n' + buildReferenceLine(global) + '\n');
  symlinkSync(second, rules, 'file');
  assert.equal(requestResidentRuleChange('disconnect', opts).result.removedLines, 1);
  assert.equal(readFileSync(second, 'utf8'), '乙\n');
  assert.match(readFileSync(first, 'utf8'), /天工常驻规则/);
});

for (const encoding of ['utf16le', 'utf16be', 'gbk']) {
  test('W1R3-20 开局按原编码读取规则与引用，按原字节计算引用上限 ' + encoding, (t) => {
    const { opts, rules, global } = setup(t);
    writeFileSync(rules, encodeText('# 用户规则\r\n', encoding));
    assert.equal(requestResidentRuleChange('connect', opts).ok, true);
    const body = encodeText((encoding === 'gbk' ? '' : '\ufeff') + guidance, encoding);
    writeFileSync(global, body);
    const corpus = assertResident({ ...opts, maxReferencedBytes: body.length });
    assert.equal(corpus.referencedBytes, body.length);
    assert.ok(corpus.paths.has(residentPathKey(global)));
  });
}

test('W1R3-20 宿主多级链接读最终目标，按宿主路径展开相对引用并记录指纹', (t) => {
  const { base, opts, rules } = setup(t);
  const real = join(base, 'target.md'), mid = join(base, 'mid.md');
  writeFileSync(real, encodeText('\ufeff@[引用](./more.md)\n', 'utf16be'));
  writeFileSync(join(opts.configRoot, 'more.md'), guidance);
  symlinkSync(real, mid, 'file');
  symlinkSync(mid, rules, 'file');
  const corpus = assertResident(opts);
  assert.ok(corpus.paths.has(residentPathKey(rules)));
  const before = scanPrefixFingerprintsOnce({ ...opts, workspaceRoots: [] });
  assert.equal(before.breakdown.byKind.rule.count, 1);
  assert.equal(before.breakdown.byKind.rule.bytes, readFileSync(real).length);
  assert.equal(buildPluginContextTaxReport(opts).globalPrefix.rulesTokens, before.breakdown.byKind.rule.tokens);
  writeFileSync(real, encodeText('\ufeff# 已修改\n', 'utf16be'));
  const after = scanPrefixFingerprintsOnce({ ...opts, workspaceRoots: [] });
  assert.equal(after.newChanges.length, 1);
  assert.equal(after.newChanges[0].changeType, 'modified');
  assert.equal(after.newChanges[0].displayPath, '~/.gemini/config/AGENTS.md');
  assert.equal(readFileSync(getPrefixFingerprintPath(opts.dataDir), 'utf8').includes('target.md'), false);
  assert.equal(lstatSync(rules).isSymbolicLink(), true);
});

test('W1R3-20 宿主规则超过 512 KB 时尾部引用仍可识别', (t) => {
  const { opts, rules, global } = setup(t);
  writeFileSync(rules, 'x'.repeat(540 * 1024));
  assert.equal(requestResidentRuleChange('connect', opts).ok, true);
  writeFileSync(global, guidance);
  assertResident(opts);
  assert.equal(requestResidentRuleChange('disconnect', opts).result.removedLines, 1);
  assert.equal(readFileSync(rules, 'utf8'), 'x'.repeat(540 * 1024));
});

test('W1R3-20 已接入的常驻文件尾部可去重，累计字节不足时跳过整份文件', (t) => {
  const { opts, global } = setup(t);
  mkdirSync(join(opts.tiangongHome, 'rules'), { recursive: true });
  const bytes = encodeText('\ufeff' + 'x'.repeat(270 * 1024) + guidance, 'utf16be');
  writeFileSync(global, bytes);
  assert.equal(requestResidentRuleChange('connect', opts).ok, true);
  assert.equal(assertResident(opts).referencedBytes, bytes.length);
  assert.equal(collectResidentCorpus({ ...opts, maxReferencedBytes: bytes.length - 1 }).fileCount, 1);
});

test('W1R3-20 不展开目录联接、任意引用链接、硬链接或不能严格解码的文件', (t) => {
  const { base, opts, rules } = setup(t);
  const outside = join(base, 'outside');
  mkdirSync(outside);
  const real = join(outside, 'body.md');
  writeFileSync(real, guidance);
  symlinkSync(outside, join(opts.configRoot, 'dir'), 'junction');
  symlinkSync(real, join(opts.configRoot, 'symlink.md'), 'file');
  linkSync(real, join(opts.configRoot, 'hard.md'));
  writeFileSync(join(opts.configRoot, 'invalid.md'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf, 0xff]), Buffer.from(guidance)]));
  writeFileSync(rules, '@[一](dir/body.md)\n@[二](symlink.md)\n@[三](hard.md)\n@[四](invalid.md)\n');
  assert.equal(collectResidentCorpus(opts).fileCount, 1);
  unlinkSync(rules);
  linkSync(real, rules);
  assert.equal(collectResidentCorpus(opts).fileCount, 0);
});

test('W1R3-20 规则链接拒绝天工内部、目录联接与疑似凭据，状态不暴露路径原文', (t) => {
  const { base, opts, rules } = setup(t);
  mkdirSync(opts.tiangongHome);
  const privatePath = join(opts.tiangongHome, 'private.md');
  writeFileSync(privatePath, guidance);
  symlinkSync(privatePath, rules, 'file');
  assert.equal(collectResidentCorpus(opts).fileCount, 0);
  assert.equal(estimateLocalPrefixBreakdown(opts).byKind.rule.count, 0);
  unlinkSync(rules);
  const token = 'ghp_' + 'z'.repeat(36);
  const sensitive = join(base, token + '.md');
  writeFileSync(sensitive, guidance);
  symlinkSync(sensitive, rules, 'file');
  assert.equal(requestResidentRuleChange('connect', opts).ok, false);
  assert.equal(JSON.stringify(getResidentRuleStatus(opts)).includes(token), false);
  assert.equal(collectResidentCorpus(opts).fileCount, 0);
  unlinkSync(rules);
  symlinkSync(opts.tiangongHome, join(base, 'alias'), 'junction');
  symlinkSync(join(base, 'alias', 'private.md'), rules, 'file');
  assert.equal(collectResidentCorpus(opts).fileCount, 0);
});

test('W1R3-20 仓内项目规则链接按原编码展开，出仓链接与父目录联接不展开', (t) => {
  const { base, opts } = setup(t);
  const ws = join(base, 'project');
  const dir = join(ws, '.agents');
  const agents = join(dir, 'AGENTS.md');
  const target = join(ws, 'docs', 'rules.md');
  const outside = join(base, 'outside.md');
  mkdirSync(dir, { recursive: true });
  mkdirSync(join(ws, 'docs'));
  writeFileSync(join(ws, 'CLAUDE.md'), guidance);
  writeFileSync(target, encodeText('\ufeff@[项目](../CLAUDE.md)\r\n', 'utf16le'));
  writeFileSync(outside, guidance);
  symlinkSync(target, agents, 'file');
  const scan = { ...opts, workspaceRoots: [ws] };
  assertResident(scan);
  unlinkSync(agents);
  symlinkSync(outside, agents, 'file');
  assert.equal(collectResidentCorpus(scan).fileCount, 0);
  unlinkSync(agents);
  rmSync(dir, { recursive: true });
  mkdirSync(join(base, 'redirect'));
  writeFileSync(join(base, 'redirect', 'AGENTS.md'), guidance);
  symlinkSync(join(base, 'redirect'), dir, 'junction');
  assert.equal(collectResidentCorpus(scan).fileCount, 0);
});

test('W1R3-19 旧版单边括号完整引用仍能识别并无损撤销', (t) => {
  const { opts, rules, global } = setup(t, 'tool)beta');
  const line = '@[天工常驻规则](' + global.replaceAll('\\', '/') + ')';
  writeFileSync(rules, '原文\r\n' + line + '\r\n');
  assert.equal(requestResidentRuleChange('connect', opts).result.alreadyConnected, true);
  writeFileSync(global, guidance);
  assertResident(opts);
  assert.equal(requestResidentRuleChange('disconnect', opts).result.removedLines, 1);
  assert.equal(readFileSync(rules, 'utf8'), '原文\r\n');
});

test('W1R3-20 接入后超过读取上限则写前拒绝，不创建常驻文件或排队', (t) => {
  const { opts, rules, global } = setup(t);
  const large = Buffer.alloc(1024 * 1024, 0x61);
  writeFileSync(rules, large);
  assert.equal(requestResidentRuleChange('connect', { ...opts, mode: 'auto', cacheStateFn: warm }).queued, false);
  assert.equal(requestResidentRuleChange('connect', opts).ok, false);
  assert.deepEqual(readFileSync(rules), large);
  assert.equal(existsSync(global), false);
});

test('W1R3-20 项目规则接入后将超过读取上限时保留原文件', (t) => {
  const { base, opts } = setup(t);
  const ws = join(base, 'project');
  mkdirSync(join(ws, '.agents'), { recursive: true });
  writeFileSync(join(ws, 'CLAUDE.md'), guidance);
  const rules = join(ws, '.agents', 'AGENTS.md');
  const before = Buffer.alloc(512 * 1024, 0x61);
  writeFileSync(rules, before);
  assert.equal(addProjectClaudeMdReference(ws, opts).ok, false);
  assert.deepEqual(readFileSync(rules), before);
});

test('W1R3-20 不经 .agents 目录联接采集仓库外的规则或记录其指纹', (t) => {
  const { base, opts } = setup(t);
  const ws = join(base, 'project'), outside = join(base, 'redirect');
  mkdirSync(ws);
  mkdirSync(join(outside, 'rules'), { recursive: true });
  writeFileSync(join(outside, 'rules', 'outer.md'), guidance);
  symlinkSync(outside, join(ws, '.agents'), 'junction');
  assert.equal(collectResidentCorpus({ ...opts, workspaceRoots: [ws] }).fileCount, 0);
  assert.equal(estimateLocalPrefixBreakdown({ ...opts, workspaceRoot: ws }).byKind.rule.count, 0);
});
