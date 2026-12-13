/** 短标题可以按两种编码逐字节往返。分别验证规则接入、排队及项目规则追加。 */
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

function setup(t) {
  const base = mkdtempSync(join(tmpdir(), 'tg-kr-'));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const opts = {
    configRoot: join(base, 'config'), tiangongHome: join(base, 'tg'), appDataDir: join(base, 'ag'),
    dataDir: join(base, 'data'), mode: 'now'
  };
  mkdirSync(opts.configRoot);
  return { base, opts, rules: getHostUserRulesPath(opts), global: getTiangongRulesPath(opts) };
}

const warm = () => ({ cold: false, reason: 'running' });
const korean = new TextDecoder('euc-kr', { fatal: true });

for (const [title, hex] of [
  ['깃허브워크플로', 'b1eac7e3baeabff6c5a9c7c3b7ce'],
  ['릴리즈노트', 'b8b1b8aec1eeb3ebc6ae'],
  ['빌드설정', 'baf4b5e5bcb3c1a4'],
  ['요약문서', 'bfe4bee0b9aebcad'],
  ['깃허브설정', 'b1eac7e3baeabcb3c1a4']
]) {
  test('W1R4-37 EUC-KR 短标题拒写且不排队 ' + title, (t) => {
    const { opts, rules, global } = setup(t);
    const original = Buffer.from('2320' + hex + '0a', 'hex');
    assert.equal(korean.decode(original), '# ' + title + '\n');
    assert.deepEqual(encodeText(new TextDecoder('gbk').decode(original), 'gbk'), original);
    writeFileSync(rules, original);
    const result = requestResidentRuleChange('connect', opts);
    assert.equal(result.ok, false);
    assert.equal(result.result.code, 'RULES_ENCODING_UNSUPPORTED');
    assert.equal(result.result.reason, 'ambiguous_encoding');
    assert.equal(requestResidentRuleChange('connect', { ...opts, mode: 'auto', cacheStateFn: warm }).queued, false);
    const status = getResidentRuleStatus(opts);
    assert.equal(status.pending, null);
    assert.match(status.rulesFileEncoding, /EUC-KR/);
    assert.deepEqual(readFileSync(rules), original);
    assert.equal(existsSync(global), false);
  });
}

test('W1R4-37 无分隔、混有英文和 CRLF 的韩文标题均视为歧义', () => {
  for (const [title, hex] of [
    ['덮어쓰기', 'b5a4beeebeb2b1e2'],
    ['풀리퀘스트', 'c7aeb8aec4f9bdbac6ae'],
    ['애플리케이션', 'bed6c7c3b8aec4c9c0ccbcc7'],
    ['커밋메시지', 'c4bfb9d4b8debdc3c1f6'],
    ['로그아웃', 'b7ceb1d7bec6bff4'],
    ['작업흐름', 'c0dbbef7c8e5b8a7'],
    ['제목세션', 'c1a6b8f1bcbcbcc7'],
    ['접속도구', 'c1a2bcd3b5b5b1b8'],
    ['폴백도구', 'c6fab9e9b5b5b1b8'],
    ['파일읽기', 'c6c4c0cfc0d0b1e2']
  ]) {
    const bytes = Buffer.from(hex, 'hex');
    assert.equal(korean.decode(bytes), title);
    for (const input of [bytes, Buffer.concat([Buffer.from('## API - '), bytes, Buffer.from(' v2\r\n')])]) {
      assert.deepEqual(decodeTextFile(input), { ok: false, reason: 'ambiguous_encoding', hint: 'korean' }, title);
    }
  }
});

test('W1R4-37 等待冷却时用户换成韩文短标题，原件不变且清除请求', (t) => {
  const { opts, rules, global } = setup(t);
  writeFileSync(rules, '# Rules\n');
  assert.equal(requestResidentRuleChange('connect', { ...opts, mode: 'auto', cacheStateFn: warm }).queued, true);
  const original = Buffer.from('2320baf4b5e5bcb3c1a40d0a', 'hex');
  writeFileSync(rules, original);
  const result = processPendingResidentRuleChange({ ...opts, cacheStateFn: () => ({ cold: true }) });
  assert.equal(result.result.code, 'RULES_ENCODING_UNSUPPORTED');
  assert.deepEqual(readFileSync(rules), original);
  assert.equal(existsSync(global), false);
  assert.equal(getResidentRuleStatus(opts).pending, null);
});

test('W1R4-37 项目规则遇到韩文短标题时拒绝追加 CLAUDE.md 引用', (t) => {
  const { opts, base } = setup(t);
  const repo = join(base, 'repo');
  mkdirSync(join(repo, '.agents'), { recursive: true });
  writeFileSync(join(repo, 'CLAUDE.md'), '# Project\n');
  const path = join(repo, '.agents', 'AGENTS.md');
  const original = Buffer.from('2320bfe4bee0b9aebcad0a', 'hex');
  writeFileSync(path, original);
  const result = addProjectClaudeMdReference(repo, opts);
  assert.equal(result.code, 'RULES_ENCODING_UNSUPPORTED');
  assert.match(result.message, /EUC-KR/);
  assert.deepEqual(readFileSync(path), original);
});

test('W1R4-37 同样可解为纯韩文的中文 GBK 标题能正常接入、逐字节撤销', (t) => {
  const { opts, rules } = setup(t);
  for (const title of [
    '归档标记', '归档目标', '如何评价', '过后归档', '个人技能', '目标版本',
    '目标架构', '缓存管理', '个人环境笔记', '前后对比', '记录档案', '快快乐乐'
  ]) {
    const bytes = encodeText(title, 'gbk');
    assert.match(korean.decode(bytes), /^[가-힣]+$/u, title);
    const original = Buffer.concat([Buffer.from('# '), bytes, Buffer.from('\r\n')]);
    writeFileSync(rules, original);
    assert.equal(decodeTextFile(original).encoding, 'gbk', title);
    assert.equal(requestResidentRuleChange('connect', opts).ok, true, title);
    const after = readFileSync(rules);
    assert.deepEqual(after.subarray(0, original.length), original);
    assert.match(new TextDecoder('gbk', { fatal: true }).decode(after), /@\[天工常驻规则\]\(.*\)\r\n$/);
    assert.equal(requestResidentRuleChange('disconnect', opts).ok, true, title);
    assert.deepEqual(readFileSync(rules), original);
  }
});
